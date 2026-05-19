# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- **Progress Notifications**: Fixed an ESLint `@typescript-eslint/restrict-template-expressions` error in the `admin/backup` tools by explicitly coercing data lengths to strings during progress emission.
