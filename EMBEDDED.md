# Krypton Embedded — design

> **Status: design only.** Nothing in this document is implemented
> beyond groundwork that already exists for other reasons (the
> minimal runtime profile). Embedded support is a first-class
> architectural target of Krypton from the start — designed now,
> built in stages (§9) — so that today's decisions do not paint us
> into a hosted-only corner. Read with MASTER-BLUEPRINT.md §5.

## 1. Position and principles

Krypton targets everything from tiny microcontrollers to servers,
desktops, and cloud infrastructure — **one language, every
computing environment.** Embedded is not a stripped-down dialect:
it is the same language, the same checker, and the same front end,
compiled under a stricter execution profile (§2) for freestanding
targets. A program that type-checks for embedded checks everywhere;
the embedded profile only ever *rejects more*, never less.

Design principles for the embedded target:

1. **No hidden hosted assumptions.** Anything that needs an OS
   (threads, files, `printf`-to-stdout, the heap) must be visible
   in the profile that allows it — and rejected loudly elsewhere.
2. **Predictable by default.** Fixed-size arrays, no GC pauses, no
   lazy allocation: the things that exist today (stack slots,
   value structs, bounds checks) have constant, analyzable cost.
3. **Small is a feature.** Generated code must be able to shrink
   to fit flash: no runtime objects unless used (the minimal
   profile already proves this shape), no unused helpers.
4. **C interop is the hardware bridge.** Vendor SDKs are C. The
   HAL (§6) reaches peripherals through C libraries and FFI, not
   through new privileged syntax in the core language.

## 2. Execution profiles (one language, several profiles)

Profiles are checker gates plus libraries on the same language —
never separate languages. Today's `--runtime minimal|standard`
is the base of this ladder:

| Profile | Meaning | Runtime today |
|---|---|---|
| **Krypton Core** | General-purpose programming (default) | `--runtime standard`: full built-ins, `runtime/krypton_runtime.c` linked |
| **Krypton Systems** | Low-level/systems programming: io/fs/process modules, C interop (planned) | Standard profile + systems libraries (v0.5+) |
| **Krypton Embedded** | Microcontrollers & bare-metal firmware | `--runtime minimal` is the proto-profile; a dedicated `embedded` profile is designed in §5 |
| **Krypton Web** | Web applications & WebAssembly | Planned WASM emitter (§4); deterministic subset for smart contracts |
| **Krypton AI** | ML/data libraries (training on Core, inference on Core/Embedded/Web) | Library direction, not a compiler mode |

## 3. Target architectures

Recommended order (backend support matures unevenly; nothing here
is claimed today):

| Architecture | Path | Notes |
|---|---|---|
| x86-64 (hosted) | LLVM/C today | Development and reference platform |
| ARM Cortex-M | C backend cross-compile first, then LLVM `--target` | Primary MCU target (STM32-class) |
| ARM Cortex-A | LLVM/C cross-compile | Linux-capable embedded (SBCs, gateways) where hosted assumptions partly return |
| RISC-V | LLVM/C cross-compile | Open-ISA MCU and embedded Linux |
| AVR | C backend (8-bit) | Smallest targets; size discipline matters most here |
| WebAssembly | Future emitter | Also the Docs playground and smart-contract vehicle |

## 4. Application domains (planned)

Microcontrollers (ESP32, STM32, AVR, Cortex-M families), IoT
(smart devices, sensors, connected appliances, industrial
monitoring), robotics (controllers, motor control, automation),
automotive embedded controllers, industrial systems (PLC
integration, machine controllers, real-time monitoring), firmware
and bootloaders, hardware drivers, and edge-AI inference on
supported devices. Hardware programming surface: GPIO, UART, SPI,
I²C, CAN, PWM — via the HAL (§6), all future work.

## 5. The embedded profile (proposed `--runtime embedded`)

A checker profile stricter than `minimal`. When implemented,
rejections take the next KRY31xx codes (assigned at implementation
time and catalogued in ERROR-CODES.md):

- **No threads:** `spawn`, channels, `send`/`recv`/`dup`/`join`
  rejected (already true under `minimal`). A future cooperative
  task model for RTOS targets is a separate design decision.
- **No implicit heap:** code paths that allocate in today's C
  backend (channels, spawn packs — already excluded) and any
  future string-producing built-ins require an allocator story
  (§7) before they are allowed.
- **No hosted output:** `say` needs an output sink. The design
  direction is that the profile supplies a sink (UART, debug
  console, memory buffer) at build/link time; stdout is never
  assumed. Syntax/semantics of `say` do not change.
- **Freestanding emission:** no libc headers, no libc calls
  (§8 inventory). `strlen`/`strcmp`/`fabs` usages must be
  satisfied by compiler-rt/libgcc equivalents or rejected.
- **Deterministic subset:** indexing remains bounds-checked
  (constant cost); recursion remains the programmer's stack
  responsibility (already true, documented).

## 6. Hardware abstraction direction

- **HAL as libraries, not syntax.** GPIO/UART/SPI/I²C/CAN/PWM
  access comes from Krypton libraries backed by vendor C SDKs
  through the planned C-interop/FFI surface. The core language
  gains no privileged hardware syntax.
- **Memory-mapped I/O** goes through library functions over
  `volatile` C accessors — the checker still governs borrows and
  moves of the values involved.
- **Interrupts:** handler registration via library callbacks is
  the direction; the exact model (which functions may be handlers,
  what they may call) is an open design decision to record here
  before implementation. No real-time guarantee is claimed until
  a target has measured, documented timing behaviour.
- **Linker scripts & startup:** build flags pass through to the
  C compiler/linker (`-T`, `-nostdlib`, `-ffreestanding` today;
  `--target` + `-fuse-ld` equivalents for LLVM), so existing
  vendor tooling keeps working. Krypton Build owns these flags
  in the manifest (§2 profile + target fields are the likely home).

## 7. Memory on constrained RAM

Today's model — stack slots, value structs, fixed-size arrays,
deterministically freed owned strings/containers (channels and
spawn packs still leak) — is *predictable* but not yet
*sufficient* for long-running firmware. The embedded profile
therefore depends on the later memory work; candidate directions,
decision recorded here when taken:

- **Static/stack-first discipline:** profile rules that keep
  allocations bounded and visible (fixed-size arrays help here).
- **Arena/pool allocation** for string-like data with
  programmer-controlled regions, instead of malloc.
- **Drop/free** (roadmap v0.5) so owned values release storage at
  deterministic points — the cleanest long-term answer, and the
  prerequisite for any stronger safety claim anywhere.

Until then: embedded claims are limited to "compiles freestanding
and runs" (stage E1, §9) — never "production firmware ready".

## 8. Current blockers (verified inventory, 2026-12-31)

From the actual emitters — what must change for freestanding use:

| Blocker | Where | Embedded consequence |
|---|---|---|
| LLVM IR has no `target triple`/`datalayout`; declares libc `printf`, `strlen`, `strcmp`, `fabs`, `abort` | `src/llvm.ts` header | Cross-compile needs a chosen triple per target + freestanding runtime pieces |
| C output unconditionally includes `<stdio.h>`, `<stdlib.h>`, `<string.h>`, `<math.h>` | `src/cbackend.ts` header | Needs a freestanding header mode |
| `say` lowers to `printf` (and `%g` float formatting) | both backends | Needs the output-sink design (§5) |
| Channels/spawn packs/tasks use `malloc` + pthreads | C backend concurrency code | Already excluded by `minimal`; embedded profile keeps them out |
| Bounds-failure path calls `abort()` / prints to stderr | both backends | Target-appropriate trap/abort hook needed |
| Strings are NUL-terminated `char*` (literals or runtime buffers) | both backends | Fine for flash literals; runtime strings need §7 |
| Interpreter assumes a hosted JS runtime | `src/interpreter.ts` | Irrelevant to target; remains the conformance reference |

Already favourable: the minimal profile links **no** runtime
objects and rejects `sha256`/concurrency in the checker; generated
C is structurally cross-compilable today (`cc -ffreestanding`
with a sink for `printf` would get `examples/arrays.kr`-class
programs a long way); arrays are fixed-size values with no heap
headers; there is no GC.

## 9. Staged milestones

- **E0 — Design (this document).** Profiles, targets, blockers,
  and the rules above. ← *here*
- **E1 — Freestanding C emission.** Embedded profile gate in the
  checker; header/sink modes in the C backend; hello-class
  programs cross-compiled (e.g. `arm-none-eabi-gcc`) and run under
  an emulator or on hardware in CI where available.
- **E2 — LLVM cross-compilation.** Per-target triple/datalayout;
  `clang --target` builds; size reporting in the build output.
- **E3 — HAL v0.** GPIO/UART libraries over C interop for one
  reference MCU family; linker-script pass-through in manifests.
- **E4 — Real-time/RTOS.** Interrupt model, RTOS task mapping,
  timing documentation per target. No claims before measurements.

## 10. Non-goals (explicit)

Certification readiness (medical/automotive safety standards),
hard real-time guarantees, and driver ecosystems are **not**
goals until the stages above produce measured evidence. Edge AI
is a library direction on these targets (§2), not a compiler
feature. Anything not in §9 as shipped does not exist.
