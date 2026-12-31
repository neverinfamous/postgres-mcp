#!/usr/bin/env pwsh
<#
.SYNOPSIS
    Resets the postgres-mcp test database by cleaning up all accumulated test artifacts and re-seeding.

.DESCRIPTION
    This script performs a full cleanup of the postgres-mcp test database:
    1. Drops test schemas (test_schema, test_vector_schema, stress_*, test_schema_*, temp_schema_*)
    2. Drops test/stress/temp views (test_view_*, stress_view_*, temp_view_*, test_order_summary)
    3. Drops test functions/procedures, triggers, sequences, and inactive test_resource_slot
    4. Drops temp_* tables
    5. Cleans up pg_partman configurations and template tables
    6. Detaches partitions and drops test_* tables
    7. Drops ai_test_* tables
    8. Drops other accumulated artifact tables (partman_*, prompt_*, mcp_*, _mcp_schema_versions, etc.)
    8b. Unschedules test/checklist/temp/stress pg_cron jobs and drops orphaned test roles (temp_test_role_*, stress_test_role_*)
    9. Re-seeds the database from test-database.sql
    10. Re-seeds resources data from test-resources.sql

.PARAMETER SkipVerify
    Skip the verification step after reset.

.PARAMETER DetailedOutput
    Show detailed output for each step.

.EXAMPLE
    .\reset-database.ps1

.EXAMPLE
    .\reset-database.ps1 -SkipVerify
#>

param(
    [switch]$SkipVerify,
    [switch]$DetailedOutput
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$SqlFile = Join-Path $ScriptDir "test-database.sql"

# Colors for output
function Write-Step { param($Step, $Message) Write-Host "`n[$Step/10] " -ForegroundColor Cyan -NoNewline; Write-Host $Message -ForegroundColor White }
function Write-Success { param($Message) Write-Host "  OK " -ForegroundColor Green -NoNewline; Write-Host $Message }
function Write-Info { param($Message) Write-Host "  -> " -ForegroundColor DarkGray -NoNewline; Write-Host $Message -ForegroundColor DarkGray }
function Write-Err { param($Message) Write-Host "  ERR " -ForegroundColor Red -NoNewline; Write-Host $Message -ForegroundColor Red }

Write-Host "`n+============================================================+" -ForegroundColor Magenta
Write-Host "|           PostgreSQL MCP Test Database Reset               |" -ForegroundColor Magenta
Write-Host "+============================================================+" -ForegroundColor Magenta

# Verify prerequisites
if (-not (Test-Path $SqlFile)) {
    Write-Err "test-database.sql not found at: $SqlFile"
    exit 1
}

$DB_PASSWORD = $env:POSTGRES_PASSWORD
if ([string]::IsNullOrWhiteSpace($DB_PASSWORD)) { $DB_PASSWORD = "postgres" }

$prevPgPassword = $env:PGPASSWORD
$env:PGPASSWORD = $DB_PASSWORD
try {

# Check Docker is running and container exists
$containerCheck = (docker container inspect -f '{{.State.Running}}' postgres-server 2>&1) -join ""
if ($containerCheck -notmatch "true") {
    Write-Err "postgres-server container is not running. Start it first."
    exit 1
}
Write-Host "`nContainer: " -NoNewline; Write-Host "postgres-server" -ForegroundColor Green -NoNewline; Write-Host " is running"

$failedSteps = 0

# ============================================================================
# Step 1: Drop test schemas
# ============================================================================
Write-Step "1" "Dropping test schemas..."

$sql1 = @"
DO `$`$
DECLARE r RECORD;
BEGIN
    -- Drop known test schemas
    DROP SCHEMA IF EXISTS test_schema CASCADE;
    DROP SCHEMA IF EXISTS test_vector_schema CASCADE;
    -- Drop temporary/stress test schemas (stress_*, test_schema_*, and temp_schema_* prefixes)
    FOR r IN SELECT nspname FROM pg_namespace WHERE starts_with(nspname, 'stress_') OR starts_with(nspname, 'test_schema_') OR starts_with(nspname, 'temp_schema_')
    LOOP
        EXECUTE 'DROP SCHEMA IF EXISTS ' || quote_ident(r.nspname) || ' CASCADE';
    END LOOP;
END`$`$;
"@
$result = $sql1 | docker exec -i -e PGPASSWORD postgres-server psql -v ON_ERROR_STOP=1 -U postgres -d postgres 2>&1
if ($LASTEXITCODE -eq 0) {
    Write-Success "Dropped test_schema, test_vector_schema, and dynamic test/stress/temp schemas"
} else {
    Write-Err "Failed to drop schemas: $result"
    $failedSteps++
}

# ============================================================================
# Step 2: Drop test views
# ============================================================================
Write-Step "2" "Dropping test views..."

$sql2 = @"
DO `$`$
DECLARE r RECORD;
BEGIN
    FOR r IN SELECT schemaname, viewname FROM pg_views
             WHERE (starts_with(viewname, 'test_view_') OR starts_with(viewname, 'stress_view_') OR starts_with(viewname, 'temp_view_')) AND schemaname = 'public'
    LOOP
        EXECUTE 'DROP VIEW IF EXISTS ' || quote_ident(r.schemaname) || '.' || quote_ident(r.viewname) || ' CASCADE';
    END LOOP;
    FOR r IN SELECT schemaname, matviewname FROM pg_matviews
             WHERE (starts_with(matviewname, 'test_view_') OR starts_with(matviewname, 'stress_view_') OR starts_with(matviewname, 'temp_view_')) AND schemaname = 'public'
    LOOP
        EXECUTE 'DROP MATERIALIZED VIEW IF EXISTS ' || quote_ident(r.schemaname) || '.' || quote_ident(r.matviewname) || ' CASCADE';
    END LOOP;
    -- Also drop the seeded view
    DROP VIEW IF EXISTS test_order_summary CASCADE;
END`$`$;
"@
$result = $sql2 | docker exec -i -e PGPASSWORD postgres-server psql -v ON_ERROR_STOP=1 -U postgres -d postgres 2>&1
if ($LASTEXITCODE -eq 0) {
    Write-Success "Dropped test views"
} else {
    Write-Err "Failed to drop test views: $result"
    $failedSteps++
}

# ============================================================================
# Step 3: Drop test functions, triggers, and sequences
# ============================================================================
Write-Step "3" "Dropping test functions, triggers, and sequences..."

$sql3a = @"
DO `$`$
DECLARE r RECORD;
BEGIN
    -- Drop test and stress functions/procedures (with identity arg signatures for overloads)
    FOR r IN SELECT n.nspname AS routine_schema,
                    p.proname AS routine_name,
                    p.prokind,
                    pg_get_function_identity_arguments(p.oid) AS identity_args
             FROM pg_proc p
             JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE p.prokind IN ('f', 'p')
               AND (starts_with(p.proname, 'test_func_') OR starts_with(p.proname, 'stress_func_') OR p.proname = 'test_get_order_count' OR starts_with(p.proname, 'fn_occ_temp_') OR starts_with(p.proname, 'fn_occ_stress_') OR starts_with(p.proname, 'fn_occ_test_'))
    LOOP
        IF r.prokind = 'p' THEN
            EXECUTE 'DROP PROCEDURE IF EXISTS ' || quote_ident(r.routine_schema) || '.' || quote_ident(r.routine_name) || '(' || r.identity_args || ') CASCADE';
        ELSE
            EXECUTE 'DROP FUNCTION IF EXISTS ' || quote_ident(r.routine_schema) || '.' || quote_ident(r.routine_name) || '(' || r.identity_args || ') CASCADE';
        END IF;
    END LOOP;
    -- Drop test, stress, and temp triggers
    FOR r IN SELECT trigger_name, event_object_table
             FROM information_schema.triggers
             WHERE (starts_with(trigger_name, 'test_trig_') OR starts_with(trigger_name, 'stress_trig_') OR starts_with(trigger_name, 'temp_trig_')) AND trigger_schema = 'public'
    LOOP
        EXECUTE 'DROP TRIGGER IF EXISTS ' || quote_ident(r.trigger_name) || ' ON ' || quote_ident(r.event_object_table) || ' CASCADE';
    END LOOP;
    -- Drop test, stress, and orphaned temp sequences (not in test_schema, which was already dropped)
    FOR r IN SELECT schemaname, sequencename FROM pg_sequences
             WHERE (starts_with(sequencename, 'test_seq_') OR starts_with(sequencename, 'stress_seq_') OR starts_with(sequencename, 'temp_')) AND schemaname = 'public'
    LOOP
        EXECUTE 'DROP SEQUENCE IF EXISTS ' || quote_ident(r.schemaname) || '.' || quote_ident(r.sequencename) || ' CASCADE';
    END LOOP;
    -- Drop inactive test_resource_slot so stale retained WAL is cleared on reset
    IF EXISTS (SELECT 1 FROM pg_replication_slots WHERE slot_name = 'test_resource_slot' AND NOT active) THEN
        PERFORM pg_drop_replication_slot('test_resource_slot');
    END IF;
END`$`$;
"@
$result = $sql3a | docker exec -i -e PGPASSWORD postgres-server psql -v ON_ERROR_STOP=1 -U postgres -d postgres 2>&1
if ($LASTEXITCODE -eq 0) {
    Write-Success "Dropped test functions, triggers, and sequences"
} else {
    Write-Err "Failed to drop test functions/triggers/sequences: $result"
    $failedSteps++
}

# ============================================================================
# Step 4: Drop temp_* tables
# ============================================================================
Write-Step "4" "Dropping temp_* tables..."

$sql4 = @"
DO `$`$
DECLARE r RECORD;
BEGIN
    FOR r IN SELECT schemaname, tablename FROM pg_tables
             WHERE starts_with(tablename, 'temp_') AND schemaname = 'public'
    LOOP
        EXECUTE 'DROP TABLE IF EXISTS ' || quote_ident(r.schemaname) || '.' || quote_ident(r.tablename) || ' CASCADE';
    END LOOP;
END`$`$;
"@
$result = $sql4 | docker exec -i -e PGPASSWORD postgres-server psql -v ON_ERROR_STOP=1 -U postgres -d postgres 2>&1
if ($LASTEXITCODE -eq 0) {
    Write-Success "Dropped all temp_* tables"
} else {
    Write-Err "Failed to drop temp_* tables: $result"
    $failedSteps++
}

# ============================================================================
# Step 5: Clean up pg_partman configurations
# ============================================================================
Write-Step "5" "Cleaning up pg_partman configurations..."

$sql5 = @"
DO `$`$
DECLARE r RECORD;
BEGIN
    -- Delete partman configs for test_*, temp_*, stress_*, and partman_* tables (prevents orphaned configs)
    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_partman') THEN
        DECLARE
            v_schema TEXT;
        BEGIN
            SELECT extnamespace::regnamespace::text INTO v_schema FROM pg_extension WHERE extname = 'pg_partman';
            -- Clean sub-partition configs first (FK to part_config)
            IF EXISTS (SELECT 1 FROM pg_tables WHERE tablename = 'part_config_sub' AND schemaname = v_schema) THEN
                EXECUTE format('DELETE FROM %I.part_config_sub WHERE sub_parent LIKE ''public.test_%%'' OR sub_parent LIKE ''public.temp_%%'' OR sub_parent LIKE ''public.stress_%%'' OR sub_parent LIKE ''public.partman_%%''', v_schema);
            END IF;
            IF EXISTS (SELECT 1 FROM pg_tables WHERE tablename = 'part_config' AND schemaname = v_schema) THEN
                EXECUTE format('DELETE FROM %I.part_config WHERE parent_table LIKE ''public.test_%%'' OR parent_table LIKE ''public.temp_%%'' OR parent_table LIKE ''public.stress_%%'' OR parent_table LIKE ''public.partman_%%''', v_schema);
            END IF;
        END;
    END IF;

    -- Drop template tables created by partman for test, temp, stress, and partman tables
    FOR r IN SELECT schemaname, tablename FROM pg_tables
             WHERE (
                 tablename LIKE 'template_public_test_%'
                 OR tablename LIKE 'template_public_temp_%'
                 OR tablename LIKE 'template_public_stress_%'
                 OR tablename LIKE 'template_public_partman_%'
             ) AND schemaname = 'public'
    LOOP
        EXECUTE 'DROP TABLE IF EXISTS ' || quote_ident(r.schemaname) || '.' || quote_ident(r.tablename) || ' CASCADE';
    END LOOP;
END`$`$;
"@
$result = $sql5 | docker exec -i -e PGPASSWORD postgres-server psql -v ON_ERROR_STOP=1 -U postgres -d postgres 2>&1
if ($LASTEXITCODE -eq 0) {
    Write-Success "Cleaned up pg_partman configurations and template tables"
} else {
    Write-Err "Failed to clean up pg_partman configurations: $result"
    $failedSteps++
}

# ============================================================================
# Step 6: Drop test_* tables
# ============================================================================
Write-Step "6" "Dropping test_* tables..."

$sql6 = @"
DO `$`$
DECLARE r RECORD;
BEGIN
    -- First, detach all child partitions from test_* partitioned parents
    -- This prevents "cannot drop ... because other objects depend on it" errors
    FOR r IN
        SELECT inhrelid::regclass::text AS child, inhparent::regclass::text AS parent
        FROM pg_inherits
        WHERE starts_with(inhparent::regclass::text, 'public.test_')
           OR starts_with(inhparent::regclass::text, 'test_')
    LOOP
        BEGIN
            EXECUTE 'ALTER TABLE ' || r.parent || ' DETACH PARTITION ' || r.child;
        EXCEPTION WHEN OTHERS THEN
            RAISE WARNING 'Could not detach partition % from %: %', r.child, r.parent, SQLERRM;
        END;
    END LOOP;

    -- Now drop all test_* tables (parents and former children)
    FOR r IN SELECT schemaname, tablename FROM pg_tables
             WHERE starts_with(tablename, 'test_') AND schemaname = 'public'
    LOOP
        EXECUTE 'DROP TABLE IF EXISTS ' || quote_ident(r.schemaname) || '.' || quote_ident(r.tablename) || ' CASCADE';
    END LOOP;
END`$`$;
"@
$result = $sql6 | docker exec -i -e PGPASSWORD postgres-server psql -v ON_ERROR_STOP=1 -U postgres -d postgres 2>&1
if ($LASTEXITCODE -eq 0) {
    Write-Success "Dropped all test_* tables"
} else {
    Write-Err "Failed to drop test_* tables: $result"
    $failedSteps++
}

# ============================================================================
# Step 7: Drop ai_test_* tables
# ============================================================================
Write-Step "7" "Dropping ai_test_* tables..."

$sql7 = @"
DO `$`$
DECLARE r RECORD;
BEGIN
    FOR r IN SELECT schemaname, tablename FROM pg_tables
             WHERE starts_with(tablename, 'ai_test_') AND schemaname = 'public'
    LOOP
        EXECUTE 'DROP TABLE IF EXISTS ' || quote_ident(r.schemaname) || '.' || quote_ident(r.tablename) || ' CASCADE';
    END LOOP;
END`$`$;
"@
$result = $sql7 | docker exec -i -e PGPASSWORD postgres-server psql -v ON_ERROR_STOP=1 -U postgres -d postgres 2>&1
if ($LASTEXITCODE -eq 0) {
    Write-Success "Dropped all ai_test_* tables"
} else {
    Write-Err "Failed to drop ai_test_* tables: $result"
    $failedSteps++
}

# ============================================================================
# Step 8: Drop other accumulated artifacts
# ============================================================================
Write-Step "8" "Dropping other accumulated artifacts..."
Write-Info "partman_*, prompt_*, mcp_*, orders_*, ltree_*, fts_*, spatial_places*, jsonb_*, notebook_*, e2e_*, empty_*, batch_*, verify_*, audit_test_*, smoke_*, etc."

$sql8 = @"
DO `$`$
DECLARE r RECORD;
BEGIN
    FOR r IN SELECT schemaname, tablename FROM pg_tables
             WHERE (
                 starts_with(tablename, 'partman_')
                 OR starts_with(tablename, 'prompt_')
                 OR starts_with(tablename, 'mcp_')
                 OR starts_with(tablename, 'orders_')
                 OR starts_with(tablename, 'ltree_')
                 OR starts_with(tablename, 'fts_')
                 OR starts_with(tablename, 'spatial_places')
                 OR starts_with(tablename, 'jsonb_')
                 OR starts_with(tablename, 'notebook_')
                 OR tablename IN ('categories','documents','locations','vector_docs','txn_demo','t','t1','t2','test','temp')
                 OR starts_with(tablename, 'empty_')
                 OR starts_with(tablename, 'batch_')
                 OR starts_with(tablename, 'stress_')
                 OR starts_with(tablename, 'audit_test_')
                 OR starts_with(tablename, 'smoke_')
                 OR starts_with(tablename, 'e2e_')
                 OR starts_with(tablename, 'verify_')
                 OR tablename = '_mcp_schema_versions'
             )
             AND schemaname = 'public'
             AND tablename != 'spatial_ref_sys'
    LOOP
        EXECUTE 'DROP TABLE IF EXISTS ' || quote_ident(r.schemaname) || '.' || quote_ident(r.tablename) || ' CASCADE';
    END LOOP;
END`$`$;
"@
$result = $sql8 | docker exec -i -e PGPASSWORD postgres-server psql -v ON_ERROR_STOP=1 -U postgres -d postgres 2>&1
if ($LASTEXITCODE -eq 0) {
    Write-Success "Dropped all accumulated artifact tables"
} else {
    Write-Err "Failed to drop artifact tables: $result"
    $failedSteps++
}

# ============================================================================
# Step 8b: Clean up pg_cron jobs and orphaned test roles
# ============================================================================
Write-Step "8b" "Cleaning up pg_cron jobs and orphaned test roles..."

$sql8b = @"
DO `$`$
DECLARE r RECORD;
BEGIN
    -- Unschedule test/checklist/temp/stress pg_cron jobs (prevents duplicate resource_test_job rows on re-seed)
    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron')
       AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'cron' AND table_name = 'job') THEN
        FOR r IN
            SELECT jobid
            FROM cron.job
            WHERE jobname = 'resource_test_job'
               OR starts_with(jobname, 'checklist_')
               OR starts_with(jobname, 'temp_')
               OR starts_with(jobname, 'stress_')
        LOOP
            BEGIN
                PERFORM cron.unschedule(r.jobid);
            EXCEPTION WHEN OTHERS THEN
                RAISE WARNING 'Failed to unschedule cron job %: %', r.jobid, SQLERRM;
            END;
        END LOOP;
    END IF;

    -- Drop orphaned test roles left behind by aborted roles checklist runs
    FOR r IN
        SELECT rolname
        FROM pg_roles
        WHERE starts_with(rolname, 'temp_test_role_')
           OR starts_with(rolname, 'stress_test_role_')
    LOOP
        BEGIN
            EXECUTE 'DROP OWNED BY ' || quote_ident(r.rolname) || ' CASCADE';
            EXECUTE 'DROP ROLE IF EXISTS ' || quote_ident(r.rolname);
        EXCEPTION WHEN OTHERS THEN
            RAISE WARNING 'Failed to drop test role %: %', r.rolname, SQLERRM;
        END;
    END LOOP;
END`$`$;
"@
$result = $sql8b | docker exec -i -e PGPASSWORD postgres-server psql -v ON_ERROR_STOP=1 -U postgres -d postgres 2>&1
if ($LASTEXITCODE -eq 0) {
    Write-Success "Cleaned up pg_cron jobs and orphaned test roles"
} else {
    Write-Err "Failed to clean up pg_cron jobs or test roles: $result"
    $failedSteps++
}

# ============================================================================
# Step 9: Re-seed the database
# ============================================================================
Write-Step "9" "Re-seeding the database..."

# Stream SQL file via stdin (avoids Windows drive path issues with WSL2 docker cp)
$seedResult = Get-Content -Raw -Path $SqlFile | docker exec -i -e PGPASSWORD postgres-server psql -v ON_ERROR_STOP=1 -U postgres -d postgres 2>&1
if ($LASTEXITCODE -eq 0) {
    Write-Success "Database re-seeded from test-database.sql"
    if ($DetailedOutput) {
        Write-Info "Last 5 lines of output:"
        $seedResult | Select-Object -Last 5 | ForEach-Object { Write-Host "    $_" -ForegroundColor DarkGray }
    }
} else {
    Write-Err "Failed to seed database: $seedResult"
    exit 1
}

# ============================================================================
# Step 10: Seed resource test data
# ============================================================================
Write-Step "10" "Seeding resource test data..."

$ResourceSqlFile = Join-Path $ScriptDir "test-resources.sql"
if (Test-Path $ResourceSqlFile) {
    $resourceResult = Get-Content -Raw -Path $ResourceSqlFile | docker exec -i -e PGPASSWORD postgres-server psql -v ON_ERROR_STOP=1 -U postgres -d postgres 2>&1
    if ($LASTEXITCODE -eq 0) {
        Write-Success "Resource test data seeded from test-resources.sql"
        if ($DetailedOutput) {
            Write-Info "Last 5 lines of output:"
            $resourceResult | Select-Object -Last 5 | ForEach-Object { Write-Host "    $_" -ForegroundColor DarkGray }
        }
    } else {
        Write-Err "Failed to seed resource test data: $resourceResult"
        $failedSteps++
    }
} else {
    Write-Info "test-resources.sql not found at: $ResourceSqlFile (skipped)"
}

# ============================================================================
# Verification
# ============================================================================
if (-not $SkipVerify) {
    Write-Host "`n------------------------------------------------------------" -ForegroundColor DarkGray
    Write-Host "Verification" -ForegroundColor Yellow

    # Expected table counts (combined state after test-database.sql + test-resources.sql)
    # test-resources.sql adds: +20 locations, +25 embeddings, +50 logs, +200/-~60 measurements
    $expectedTables = @{
        "test_products" = 15
        "test_orders" = 20
        "test_jsonb_docs" = 3
        "test_articles" = 3
        "test_measurements" = -1       # ~640 (depends on random deletions); verified as >= 600
        "test_embeddings" = 75
        "test_locations" = 25
        "test_users" = 3
        "test_categories" = 6
        "test_events" = 100
        "test_secure_data" = 0
        "test_logs" = 50
        "test_departments" = 3
        "test_employees" = 5
        "test_projects" = 2
        "test_assignments" = 3
        "test_audit_log" = 3
        "test_lock_target" = 1
        "test_documents" = 5
    }

    Write-Host "`n  Table verification:" -ForegroundColor Yellow

    $unionParts = foreach ($tableName in ($expectedTables.Keys | Sort-Object)) {
        "SELECT '$tableName', COUNT(*)::bigint FROM public.$tableName"
    }
    $countSql = ($unionParts -join " UNION ALL ") + ";"
    $countResult = docker exec -e PGPASSWORD postgres-server psql -v ON_ERROR_STOP=1 -U postgres -d postgres -t -A -F "|" -c $countSql 2>&1
    $allPassed = $true
    if ($LASTEXITCODE -ne 0) {
        Write-Err "Table count verification query failed: $countResult"
        $allPassed = $false
    } else {
        $actualCounts = @{}
        $lines = if ($countResult -is [array]) { $countResult } elseif ($countResult -is [System.Management.Automation.ErrorRecord]) { @() } else { "$countResult" -split "`n" }
        foreach ($line in $lines) {
            if ($line -is [System.Management.Automation.ErrorRecord]) { continue }
            $trimmed = "$line".Trim()
            if (-not $trimmed) { continue }
            $parts = $trimmed -split '\|'
            if ($parts.Count -eq 2) {
                $actualCounts[$parts[0]] = [int64]$parts[1]
            }
        }
        foreach ($tableName in ($expectedTables.Keys | Sort-Object)) {
            $expectedCount = $expectedTables[$tableName]
            if (-not $actualCounts.ContainsKey($tableName)) {
                Write-Host "    [fail] " -ForegroundColor Red -NoNewline
                Write-Host "$tableName" -NoNewline
                Write-Host " (missing from verification output)" -ForegroundColor Red
                $allPassed = $false
                continue
            }
            $actualCount = $actualCounts[$tableName]
            if ($expectedCount -eq -1) {
                if ($actualCount -ge 600) {
                    Write-Host "    [pass] " -ForegroundColor Green -NoNewline
                    Write-Host "$tableName" -NoNewline
                    Write-Host " ($actualCount rows, >=600 expected)" -ForegroundColor Gray
                } else {
                    Write-Host "    [fail] " -ForegroundColor Red -NoNewline
                    Write-Host "$tableName" -NoNewline
                    Write-Host " (expected >=600, got $actualCount)" -ForegroundColor Red
                    $allPassed = $false
                }
            } elseif ($actualCount -eq $expectedCount) {
                Write-Host "    [pass] " -ForegroundColor Green -NoNewline
                Write-Host "$tableName" -NoNewline
                Write-Host " ($actualCount rows)" -ForegroundColor Gray
            } else {
                Write-Host "    [fail] " -ForegroundColor Red -NoNewline
                Write-Host "$tableName" -NoNewline
                Write-Host " (expected $expectedCount, got $actualCount)" -ForegroundColor Red
                $allPassed = $false
            }
        }
    }

    if ($allPassed) {
        Write-Host "`n  [OK] " -ForegroundColor Green -NoNewline
        Write-Host "All tables verified successfully"
    } else {
        Write-Host "`n  WARN " -ForegroundColor Yellow -NoNewline
        Write-Host "Some tables have unexpected row counts" -ForegroundColor Yellow
        $failedSteps++
    }

    # Check for unexpected non-seed tables
    Write-Host "`n  Artifact check:" -ForegroundColor Yellow
    $allTablesResult = docker exec -e PGPASSWORD postgres-server psql -U postgres -d postgres -t -c "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename;" 2>&1
    if ($LASTEXITCODE -ne 0) {
        Write-Err "Failed to list public tables for artifact check: $allTablesResult"
        $failedSteps++
    }
    $tableLines = if ($LASTEXITCODE -eq 0) { if ($allTablesResult -is [array]) { $allTablesResult } elseif ($allTablesResult -is [System.Management.Automation.ErrorRecord]) { @() } else { "$allTablesResult" -split "`n" } } else { @() }
    $unexpectedTables = @()
    foreach ($line in $tableLines) {
        if ($line -is [System.Management.Automation.ErrorRecord]) { continue }
        $name = "$line".Trim()
        if (-not $name) { continue }
        # Allow pg_partman extension tables (part_config, part_config_sub) -- these are not droppable
        # Allow partition children of test_events and test_logs (created by seed SQL)
        if (-not $expectedTables.ContainsKey($name) `
            -and $name -ne "spatial_ref_sys" `
            -and $name -notin @("part_config", "part_config_sub") `
            -and $name -notmatch '^test_events_\d{4}_q\d$' `
            -and $name -notmatch '^test_logs_' `
            -and $name -notmatch '^template_public_test_') {
            $unexpectedTables += $name
        }
    }

    if ($unexpectedTables.Count -gt 0) {
        Write-Host "    WARN Found $($unexpectedTables.Count) unexpected table(s) -- possible stale test artifacts:" -ForegroundColor Yellow
        foreach ($ut in $unexpectedTables) {
            Write-Host "    [stale] " -ForegroundColor Yellow -NoNewline
            Write-Host $ut -ForegroundColor Gray
        }
    } else {
        Write-Host "    [OK] " -ForegroundColor Green -NoNewline
        Write-Host "No stale test artifacts found"
    }
}

if ($failedSteps -gt 0) {
    Write-Host "`n+============================================================+" -ForegroundColor Red
    Write-Host "|        Reset Completed with $failedSteps Failed Step(s) [ERR]        |" -ForegroundColor Red
    Write-Host "+============================================================+`n" -ForegroundColor Red
    exit 1
}

Write-Host "`n+============================================================+" -ForegroundColor Green
Write-Host "|                    Reset Complete! [OK]                    |" -ForegroundColor Green
Write-Host "+============================================================+`n" -ForegroundColor Green
} finally {
    if ($null -eq $prevPgPassword) {
        Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
    } else {
        $env:PGPASSWORD = $prevPgPassword
    }
}
