# Changelog

## RC2 development

- Workloads may opt into scheduling prerequisites, bounded per-lease input, and contiguous zero-cost spans. Existing kernels keep their original call signature when no input is supplied. The binary result envelope and its maximum payload remain compatible with RC1.

## 0.1.0

- Node.js SDK with JavaScript entry points and TypeScript declarations.
- LAN cluster creation, invitation QR codes, browser workers and a built-in console.
- Public registration of browser kernel modules and host-side reducers.
- Adaptive and fixed round-robin dispatch with automatic lease recovery and cancellation.
- Public run state, device telemetry and completed-result reports.
