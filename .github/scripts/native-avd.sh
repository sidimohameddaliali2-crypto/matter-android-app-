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
