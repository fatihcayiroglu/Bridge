#!/usr/bin/env bash
# GPU, memory and power sampler for a native Linux desktop (the live-USB kit). Once a second, until <stop-file>
# exists, appends to <csv>:
#   t                 wall clock, ms
#   amd_busy          amdgpu gpu_busy_percent (Radeon 680M)
#   amd_vram_mb       amdgpu VRAM in use (the APU's carve-out), amd_gtt_mb system memory mapped for the GPU
#   amd_power_w       amdgpu hwmon power (on this APU: the whole SoC package as the firmware reports it)
#   nv_state          NVIDIA runtime power state (active / suspended): read from sysfs, which does not wake it
#   nv_util, nv_mem_mb, nv_power_w   nvidia-smi, queried only while the GPU is already active (otherwise empty),
#                     so sampling never keeps the dedicated GPU awake
#   cpu_pkg_w         RAPL package energy per second (if the kernel exposes it)
#   bat_w, bat_status battery power and status (power is only meaningful while discharging)
# usage: sampler.sh <csv> <stop-file>
set -u
csv=$1 stop=$2
amd=""; nv=""
for dev in /sys/class/drm/card*/device; do
  case "$(cat "$dev/vendor" 2>/dev/null)" in
    0x1002) amd=$(readlink -f "$dev") ;;
    0x10de) nv=$(readlink -f "$dev") ;;
  esac
done
amd_hwmon=$(ls -d "$amd"/hwmon/hwmon* 2>/dev/null | head -1)
rapl=/sys/class/powercap/intel-rapl:0/energy_uj; [[ -r $rapl ]] || rapl=""
bat=$(ls -d /sys/class/power_supply/BAT* 2>/dev/null | head -1)
read_or() { cat "$1" 2>/dev/null || echo "$2"; }
echo "t,amd_busy,amd_vram_mb,amd_gtt_mb,amd_power_w,nv_state,nv_util,nv_mem_mb,nv_power_w,cpu_pkg_w,bat_w,bat_status" > "$csv"
prev_e=""; prev_t=""
while [[ ! -e $stop ]]; do
  t=$(date +%s%3N)
  busy=""; vram=""; gtt=""; apow=""
  if [[ -n $amd ]]; then
    busy=$(read_or "$amd/gpu_busy_percent" "")
    vram=$(( $(read_or "$amd/mem_info_vram_used" 0) / 1048576 ))
    gtt=$(( $(read_or "$amd/mem_info_gtt_used" 0) / 1048576 ))
    p=$(read_or "$amd_hwmon/power1_average" "$(read_or "$amd_hwmon/power1_input" "")")
    [[ -n $p ]] && apow=$(awk -v p="$p" 'BEGIN{printf "%.2f", p/1e6}')
  fi
  state=""; nutil=""; nmem=""; npow=""
  if [[ -n $nv ]]; then
    state=$(read_or "$nv/power/runtime_status" unknown)
    if [[ $state == active ]] && command -v nvidia-smi >/dev/null; then
      IFS=', ' read -r nutil nmem npow < <(nvidia-smi --query-gpu=utilization.gpu,memory.used,power.draw --format=csv,noheader,nounits 2>/dev/null | head -1)
    fi
  fi
  cpu=""
  if [[ -n $rapl ]]; then
    e=$(cat "$rapl")
    if [[ -n $prev_e && $e -ge $prev_e ]]; then cpu=$(awk -v de=$((e - prev_e)) -v dt=$((t - prev_t)) 'BEGIN{printf "%.2f", de/1e3/dt}'); fi
    prev_e=$e; prev_t=$t
  fi
  bw=""; bs=""
  if [[ -n $bat ]]; then
    bs=$(read_or "$bat/status" "")
    if [[ -r $bat/power_now ]]; then bw=$(awk -v p="$(cat "$bat/power_now")" 'BEGIN{printf "%.2f", p/1e6}')
    elif [[ -r $bat/current_now ]]; then bw=$(awk -v i="$(cat "$bat/current_now")" -v v="$(cat "$bat/voltage_now")" 'BEGIN{printf "%.2f", i*v/1e12}'); fi
  fi
  echo "$t,$busy,$vram,$gtt,$apow,$state,$nutil,$nmem,$npow,$cpu,$bw,$bs" >> "$csv"
  sleep 1
done
