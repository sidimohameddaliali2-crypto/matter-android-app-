#!/usr/bin/env bash
# A root request restarts adbd and may lose its own transport response. Accept
# only the subsequently observed root shell on this exact disposable emulator.
prepare_native_adb_root() {
  local root_results=$1
  local observation wait_exit serial_exit qemu_exit uid_exit request_exit
  local serial_value qemu_value uid_value serial_state qemu_state uid_state
  mkdir -p "$root_results"
  : > "$root_results/adb-root.txt"
  if [[ ${ANDROID_SERIAL:-} != emulator-5554 ]]; then
    printf '%s\n' 'Root preflight requires the fixed disposable emulator serial.' >&2
    return 1
  fi

  # Four observations and at most three root requests. Every ADB command has
  # its own timeout; no unverified transport, identity or UID can pass.
  for observation in {1..4}; do
    wait_exit=0; serial_exit=1; qemu_exit=1; uid_exit=1
    serial_state=unknown; qemu_state=unknown; uid_state=unknown
    if timeout 5 adb wait-for-device >/dev/null 2>&1; then
      if serial_value=$(timeout 3 adb get-serialno 2>/dev/null); then
        serial_exit=0
        serial_value=${serial_value//$'\r'/}
        if [[ "$serial_value" == emulator-5554 ]]; then serial_state=emulator-5554; else serial_state=unexpected; fi
      else serial_exit=$?; fi
      if qemu_value=$(timeout 3 adb shell getprop ro.kernel.qemu 2>/dev/null); then
        qemu_exit=0
        qemu_value=${qemu_value//$'\r'/}
        if [[ "$qemu_value" == 0 || "$qemu_value" == 1 ]]; then qemu_state=$qemu_value; fi
      else qemu_exit=$?; fi
      if uid_value=$(timeout 3 adb shell id -u 2>/dev/null); then
        uid_exit=0
        uid_value=${uid_value//$'\r'/}
        if [[ "$uid_value" =~ ^[0-9]+$ ]]; then uid_state=$uid_value; fi
      else uid_exit=$?; fi
    else wait_exit=$?; fi
    printf 'observation=%s wait_exit=%s serial_exit=%s serial=%s qemu_exit=%s qemu=%s uid_exit=%s uid=%s\n' \
      "$observation" "$wait_exit" "$serial_exit" "$serial_state" "$qemu_exit" "$qemu_state" "$uid_exit" "$uid_state" \
      >> "$root_results/adb-root.txt"

    if [[ "$serial_state" == unexpected || "$qemu_state" == 0 ]]; then
      printf '%s\n' 'Root preflight observed a different device or a non-emulator.' >&2
      return 1
    fi
    if [[ "$serial_state" == emulator-5554 && "$qemu_state" == 1 && "$uid_exit" == 0 ]]; then
      if [[ "$uid_state" == 0 ]]; then
        printf '%s\n' 'verified_root=true' >> "$root_results/adb-root.txt"
        return 0
      fi
      if [[ "$uid_state" == 2000 && "$observation" -lt 4 ]]; then
        request_exit=0
        if timeout 5 adb root >/dev/null 2>&1; then :; else request_exit=$?; fi
        printf 'observation=%s root_request_exit=%s\n' "$observation" "$request_exit" >> "$root_results/adb-root.txt"
      elif [[ "$uid_state" != unknown && "$uid_state" != 2000 ]]; then
        printf '%s\n' 'Root preflight observed an unexpected shell UID.' >&2
        return 1
      fi
    fi
    if [[ "$observation" -lt 4 ]]; then sleep 1; fi
  done
  printf '%s\n' 'Root preflight exhausted bounded observations without verified emulator UID0.' >&2
  return 1
}
