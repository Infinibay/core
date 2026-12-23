# Infinibay Core (`@infinibay/core`)

Custom virtualization engine for managing QEMU VMs in [Infinibay](https://github.com/infinibay/infinibay).

- **Repository:** https://github.com/infinibay/core
- **Package:** `@infinibay/core`

## Overview

Infinibay Core provides TypeScript classes for building QEMU commands and managing VM process lifecycles. It offers a type-safe, fluent API that integrates with Infinibay Backend (`@infinibay/backend`).

## Important Note

This package is designed as an internal engine of the Infinibay platform and is tightly integrated with Infinibay's backend architecture.

## Features

- **Fluent API for QEMU command building**: Type-safe builder pattern for constructing QEMU command arrays
- **Safe process management**: Spawn-based process execution without shell injection risks
- **QMP socket support**: Management socket integration for VM control and live events
- **Storage management**: `qemu-img` wrapper for disk operations, backups, and snapshot management
- **State synchronization**: PostgreSQL/Prisma integration for VM state tracking and reconciliation
- **OS-specific driver presets**: Automatic optimization for Windows, Linux, and legacy operating systems
- **Networking & firewall**: Bridge/TAP management, nftables rules, and L2 overlay support
