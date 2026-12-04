#!/usr/bin/env bash
# Sourced by the hosted recovery job so creation and launch inherit the same
# Android user/AVD directories. Keep emulator disks outside uploaded results.
prepare_native_avd() {
  local system_image=$1 results=$2 task_root avd_name avd_path discovered='' candidate
  task_root=$(mktemp -d "${RUNNER_TEMP:?Hosted runner temp is required}/matter-native-avd.XXXXXX")
  export ANDROID_SDK_HOME="$task_root"
  export ANDROID_USER_HOME="$task_root/.android"
  export ANDROID_EMULATOR_HOME="$ANDROID_USER_HOME"
  export ANDROID_AVD_HOME="$ANDROID_USER_HOME/avd"
  mkdir -p "$ANDROID_AVD_HOME"
  avd_name=matter-native-recovery
  avd_path="$ANDROID_AVD_HOME/$avd_name.avd"
  printf '%s\n' "ANDROID_SDK_HOME=$ANDROID_SDK_HOME" "ANDROID_USER_HOME=$ANDROID_USER_HOME" \
    "ANDROID_EMULATOR_HOME=$ANDROID_EMULATOR_HOME" "ANDROID_AVD_HOME=$ANDROID_AVD_HOME" \
    "avd_path=$avd_path" > "$results/avd-environment.txt"
  timeout 60 avdmanager create avd --force --name "$avd_name" --package "$system_image" \
    --device pixel_2 --path "$avd_path" <<< no > "$results/avd-create.log" 2>&1
  [[ -f "$ANDROID_AVD_HOME/$avd_name.ini" && -f "$avd_path/config.ini" ]] || {
    printf '%s\n' 'The SDK did not create the expected AVD index and config.' >&2
    return 1
  }
  timeout 15 emulator -list-avds > "$results/avd-discovery.txt" 2> "$results/avd-discovery.log"
  while IFS= read -r candidate; do
    if [[ "$candidate" == "$avd_name" ]]; then discovered=1; fi
  done < "$results/avd-discovery.txt"
  [[ "$discovered" == 1 ]] || {
    printf '%s\n' 'The emulator did not discover the isolated recovery AVD.' >&2
    return 1
  }
}

# A just-booted adbd can close its transport while switching to root. Reuse
# the new transport only after checking the same disposable emulator again.
root_paired_emulator() {
  local results=$1 serial=emulator-5554 uid
  [[ ${ANDROID_SERIAL:-} == "$serial" ]] || return 1
  [[ $(timeout 10 adb -s "$serial" shell getprop ro.kernel.qemu | tr -d '\r') == 1 ]] || return 1
  if timeout 15 adb -s "$serial" root > "$results/adb-root.txt" 2>&1; then
    return 0
  fi
  grep -Fxq 'adb: unable to connect for root: closed' "$results/adb-root.txt" || {
    cat "$results/adb-root.txt" >&2
    return 1
  }
  timeout 30 adb -s "$serial" wait-for-device || return 1
  [[ $(timeout 10 adb -s "$serial" shell getprop ro.kernel.qemu | tr -d '\r') == 1 ]] || return 1
  [[ $(timeout 10 adb -s "$serial" shell getprop sys.boot_completed | tr -d '\r') == 1 ]] || return 1
  uid=$(timeout 10 adb -s "$serial" shell id -u | tr -d '\r') || return 1
  case "$uid" in
    0) printf '%s\n' 'Reconnected to the rooted emulator.' >> "$results/adb-root.txt" ;;
    2000) timeout 15 adb -s "$serial" root >> "$results/adb-root.txt" 2>&1 ;;
    *) printf 'Unexpected emulator shell UID: %s\n' "$uid" >&2; return 1 ;;
  esac
}
