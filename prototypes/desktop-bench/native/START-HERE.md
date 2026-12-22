# Bridge native Linux GPU validation: manual steps

This kit measures Electron and Rust + GPUI (plus Tauri, Slint and Iced) on this laptop's real GPUs, the Radeon 680M and the RTX 4060, under native Linux. It boots Ubuntu from a USB stick ("live session").

**What it does not touch:**
- Windows, the internal SSD's partitions and your files: Ubuntu is not installed and no internal disk is mounted.
- Firmware (BIOS/UEFI) settings and Secure Boot.

Everything the kit installs lives in RAM and disappears at shutdown. Results are written only to the kit's own USB stick. The script checks that stick is a removable USB device before writing anything.

## What you need

- **Stick A**, 8 GB or more, for Ubuntu. It will be erased.
- **Stick B**, 4 GB or more, for the kit and the results. It will be erased if you format it.
- The charger, and Wi-Fi or Ethernet (setup downloads test packages into RAM).
- Your BitLocker / device-encryption recovery key, just in case. Get it from https://aka.ms/myrecoverykey before you start. Booting once from USB with Secure Boot left on should not ask for it.
- Time: about 3 hours for the first boot, about 5 hours plus one night for the second, and 1 hour on battery.

## A. Prepare in Windows (about 30 minutes)

1. Download **Ubuntu 24.04 LTS Desktop** (the latest 24.04.x point release) from https://ubuntu.com/download/desktop. Use 24.04: the test programs were built on 24.04.
2. Check the download in PowerShell, and compare the result with the matching line of `SHA256SUMS` on https://releases.ubuntu.com/24.04/:
   ```powershell
   Get-FileHash "$env:USERPROFILE\Downloads\ubuntu-24.04*-desktop-amd64.iso" -Algorithm SHA256
   ```
3. Write the ISO to **stick A** with balenaEtcher (https://etcher.balena.io) or Rufus. In Rufus, pick partition scheme "GPT", and choose "Write in DD Image mode" when it asks. This erases stick A.
4. Format **stick B** as exFAT (File Explorer → right-click the stick → Format → exFAT), and give it the label `BRIDGEKIT`. Copy everything inside `D:\bridge-linux-live-kit\` onto it (`bench.tgz`, `node.tgz`, `run-kit.sh`, `native\`, `spikes\` and the rest).
5. Shut Windows down fully: hold **Shift** while clicking **Shut down**. This prevents a hibernated (Fast Startup) state.

## B. First boot: AMD GPU plus the open-source NVIDIA driver (NVK), Wayland (about 3 hours)

6. Insert stick A, power on, and press the one-time boot-menu key repeatedly: usually F12 (Lenovo, Dell, Acer), Esc or F8 (ASUS), F9 (HP) or F11 (MSI). Choose the USB stick (UEFI). **Do not change any BIOS settings.**
7. In the GRUB menu choose **"Try or Install Ubuntu"**. When the installer window opens, choose **"Try Ubuntu"** (or close the installer). **Never click "Install Ubuntu".**
8. Plug in the charger and connect to Wi-Fi (top-right menu).
9. Insert stick B. It appears as `/media/ubuntu/BRIDGEKIT`. **Do not open the internal drives** shown in the Files sidebar.
10. Open a terminal (**Ctrl+Alt+T**) and run:
    ```bash
    cd /media/ubuntu/BRIDGEKIT
    sha256sum -c SHA256SUMS.txt          # every line must say OK
    sudo -E bash run-kit.sh setup        # about 5-10 min: packages into RAM, GPU checks
    sudo -E bash run-kit.sh bench        # about 2-2.5 h: do not use the laptop meanwhile
    sudo -E bash run-kit.sh cold         # about 35 min
    sudo -E bash run-kit.sh spikes       # GPUI capability spikes; follow any on-screen instructions
    ```
    Keep `sudo -E` exactly as written: it lets the script find your desktop session.
11. To also cover X11:
    1. Log out (top-right → power icon → Log Out).
    2. On the login screen, click the user "Ubuntu", then the gear icon at the bottom right, choose **"Ubuntu on Xorg"**, and log in. There is no password.
    3. Open a terminal and run:
    ```bash
    cd /media/ubuntu/BRIDGEKIT
    sudo -E bash run-kit.sh setup        # fast now: re-detects for X11
    sudo -E bash run-kit.sh bench
    sudo -E bash run-kit.sh refresh      # each refresh rate the panel offers (60/120/144 Hz)
    ```
12. Run `sudo -E bash run-kit.sh status`. Then eject stick B in Files, shut down, and remove both sticks.

## C. Second boot: NVIDIA's proprietary driver (about 5 hours plus one night)

Ubuntu ships the NVIDIA driver as a kernel module signed by Canonical, so it loads with Secure Boot on. The kit installs only that signed, prebuilt module. If installing would need a DKMS build or a Secure Boot key enrolment (MOK), the kit refuses and records the NVIDIA proprietary results as blocked. **Never accept a "MOK management" or "Enroll key" screen.**

13. Boot stick A as in step 6. In the GRUB menu, highlight "Try or Install Ubuntu" and press **e**. On the line that starts with `linux`, add the text below before the final `---`. Then press **F10** (or Ctrl+X). This change applies to this boot only and is not saved anywhere.
    ```
    modprobe.blacklist=nouveau nouveau.modeset=0
    ```
14. Choose "Try Ubuntu", connect Wi-Fi, plug in the charger, insert stick B, open a terminal and run:
    ```bash
    cd /media/ubuntu/BRIDGEKIT
    sudo -E bash run-kit.sh setup
    sudo -E bash run-kit.sh nvidia       # signed NVIDIA module from Ubuntu
    ```
    Log out and log back in (Wayland, the default "Ubuntu"), then:
    ```bash
    sudo -E bash run-kit.sh setup
    sudo -E bash run-kit.sh bench
    sudo -E bash run-kit.sh cold
    ```
    Then log out, log in with "Ubuntu on Xorg", and run:
    ```bash
    sudo -E bash run-kit.sh setup && sudo -E bash run-kit.sh bench && sudo -E bash run-kit.sh refresh
    ```
15. **Overnight, on the charger** (memory growth and stability: 60-minute streaming chat sessions, 2 runs per configuration, about 8 hours with both GPUs):
    ```bash
    LONG_MIN=60 LONG_RUNS=2 sudo -E bash run-kit.sh long
    ```
16. **Battery power** (next morning, battery above 60%): unplug the charger, then run:
    ```bash
    sudo -E bash run-kit.sh power        # about 1 h
    ```
17. Run `sudo -E bash run-kit.sh status`. Then eject stick B, shut down, remove the sticks and boot Windows normally.

## D. Back in Windows

18. Plug in stick B and tell Claude its drive letter. The results are in `results\<date>\`, one folder per phase. Each holds `summary-native.txt`, `runs.json`, `gpu.csv` and the per-run logs. Claude will import them into `prototypes/desktop-bench/results/` and update `DESKTOP-ARCHITECTURE-EVALUATION.md`.

## If something goes wrong

| What you see | What to do |
|---|---|
| The laptop boots Windows instead of the USB stick | Use the one-time boot menu key again; check stick A was written in DD/image mode |
| A BitLocker recovery screen | Enter the recovery key from aka.ms/myrecoverykey; nothing was changed, it is only a precaution |
| `apt-get update failed` | Connect to the network and run the same command again |
| `nouveau is driving the NVIDIA GPU` | Expected in the first boot; follow part C for the proprietary driver |
| `no signed, prebuilt NVIDIA module` | Recorded as blocked; the NVK results from part B stand |
| The screen locks or the laptop sleeps mid-run | Setup turns both off for the live session; if it still happens, Settings → Power → set "Screen Blank" to Never and turn off automatic suspend, then rerun the phase |
| A phase stopped half-way | Results up to the last finished run are already on stick B; rerun the same command (it starts that phase again) |
