<p align="center">
  <a href="https://www.infinibay.net">
    <img src="./docs/assets/banner.png" alt="Infinibay Core — Virtualization & Networking Engine" width="100%" />
  </a>
</p>

<p align="center">
  <a href="https://github.com/Infinibay/core/releases/tag/v0.7.8"><img src="https://img.shields.io/badge/Release-v0.7.8-14b8a6?style=flat-square" alt="Release v0.7.8" /></a>
  <img src="https://img.shields.io/badge/Hypervisors-Hyperion%20KVM%20%C2%B7%20QEMU-10b981?style=flat-square" alt="Hyperion KVM and QEMU" />
  <img src="https://img.shields.io/badge/Coverage-87.5%25%20%C2%B7%20847%20Tests-6366f1?style=flat-square" alt="87.5% Coverage and 847 Tests" />
  <a href="https://github.com/Infinibay/Infinibay"><img src="https://img.shields.io/badge/Part%20of-Infinibay%20v0.1.8-0284c7?style=flat-square" alt="Part of Infinibay" /></a>
  <img src="https://img.shields.io/badge/License-AGPL--3.0--or--later-334155?style=flat-square" alt="License AGPL-3.0" />
</p>

# Infinibay Core (`@infinibay/core`)

Direct KVM virtualization, storage, and networking engine for [Infinibay](https://github.com/Infinibay/Infinibay) — driving **Hyperion KVM** (default) and **QEMU/KVM** with zero libvirt dependencies.

```mermaid
flowchart LR
  BE["@infinibay/backend"] --> LC["VMLifecycle & StateSync<br/>Locks · Crash Recovery · PrismaAdapter"]
  LC --> HYP["Hyperion KVM (Default)<br/>HyperionProcess · HyperionCtlClient · HDI v1"]
  LC --> QEMU["QEMU / KVM<br/>QemuProcess · QMPClient · QCOW2"]
  LC --> NET["Networking & Firewall<br/>Bridge/TAP · nftables · L2 Overlays · NAT"]
  LC --> GPU["Helios vGPU Registration<br/>Multi-GPU pci_bus · SHM · vhost-vsock"]
```

## Features

- **Dual Hypervisor Orchestration (Hyperion Default + QEMU):** Type-safe lifecycle, spec generation, and safe process management (`HyperionProcess` / `QemuProcess`) with zero shell injection risks.
- **Native Control Plane Clients:** `HyperionCtlClient` (AF_UNIX NDJSON `hyperionctl/1.0`) and `QMPClient` for live power events, CD-ROM hot-eject, snapshots, and graceful ACPI shutdown.
- **Storage & Snapshots (`QemuImgService` / `SnapshotManager`):** Unified **HDI v1** (`hyperion img`) and **QCOW2** image creation, CoW overlays, backing-file inheritance, snapshots, and scheduled backups (`BackupScheduler`).
- **Zero-Trust Networking & `nftables`:** Per-department bridges/TAPs, fail-closed `nftables` forward/input/output chains, domain/IP blocking, NAT, and L2 VXLAN/WireGuard overlays (`OverlayManager`).
- **Multi-Vendor Helios vGPU & HyperBus Wiring:** Automatic `virtio-vsock` CID derivation on every VM, sysfs DRM render-node → PCI bus resolution, and per-VM VRAM policy registration with `helios-host`.
- **State Synchronization & Resource Governance:** PostgreSQL/Prisma state reconciliation (`PrismaAdapter`), cgroups v2, CPU pinning, and OS-specific hardware presets (Windows 10/11 UEFI + TPM 2.0, Ubuntu, Fedora).

## Development & Testing

```bash
npm install
npm run build           # Compile TypeScript (tsc && tsc-alias)
npm test                # Run all 61 Jest suites (847 tests)
npm run test:coverage   # Run with coverage summary (87.5% statements)
```

## License

AGPL-3.0-or-later — see [LICENSE](./LICENSE).
