#!/usr/bin/env bash
# Hosted-runner diagnostics only. Never fall back to an unaccelerated emulator
# or treat a missing/inaccessible virtualization device as a successful test.
native_kvm_device_exists() { [[ -c /dev/kvm ]]; }
native_kvm_device_usable() { [[ -r /dev/kvm && -w /dev/kvm ]]; }

native_kvm_snapshot() {
  local results=$1 label=$2
  {
    printf '%s\n' "KVM checkpoint: $label"
    printf 'architecture='
    uname -m
    if native_kvm_device_exists; then printf 'character_device=true\n'; else printf 'character_device=false\n'; fi
    if native_kvm_device_usable; then printf 'read_write=true\n'; else printf 'read_write=false\n'; fi
    id
    getent group kvm || true
    ls -l /dev/kvm || true
    stat -c 'type=%F mode=%a uid=%u gid=%g' /dev/kvm || true
  } > "$results/kvm-$label.txt" 2>&1
}

prepare_native_kvm() {
  local results=$1
  native_kvm_snapshot "$results" before
  native_kvm_device_exists || {
    printf '%s\n' 'Hosted native recovery requires /dev/kvm; the runner has no KVM character device.' >&2
    return 1
  }
  printf '%s\n' 'KERNEL=="kvm", GROUP="kvm", MODE="0666", OPTIONS+="static_node=kvm"' | \
    sudo tee /etc/udev/rules.d/99-kvm4all.rules >/dev/null
  timeout 15 sudo udevadm control --reload-rules
  timeout 15 sudo udevadm trigger --name-match=kvm
  if ! timeout 15 sudo udevadm settle --timeout=10; then
    native_kvm_snapshot "$results" after
    printf '%s\n' 'KVM udev permissions did not settle within the bounded host setup wait.' >&2
    return 1
  fi
  native_kvm_snapshot "$results" after
  native_kvm_device_usable || {
    printf '%s\n' 'Hosted native recovery cannot read/write /dev/kvm after udev permissions settled.' >&2
    return 1
  }
  timeout 15 emulator -accel-check > "$results/acceleration.txt" 2>&1 || {
    printf '%s\n' 'The Android emulator rejected KVM acceleration; see acceleration.txt.' >&2
    return 1
  }
}
