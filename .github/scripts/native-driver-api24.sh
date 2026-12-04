#!/usr/bin/env bash
# Separate API 24 / 4 KiB hosted emulator only. Reuses the caller's APK; never builds or
# installs the production package, loads .env files, or contacts a live API.
set -Eeuo pipefail
mobile_root=$(cd "$(dirname "$0")/../.." && pwd)
backend_root=${NATIVE_BACKEND_DIR:?Provide the reviewed backend checkout}
artifact_dir=${NATIVE_ARTIFACT_DIR:?Provide the same-run QA APK artifact directory}
results=${NATIVE_RESULTS_DIR:?Provide the diagnostics directory}
sdk_root=${ANDROID_SDK_ROOT:-${ANDROID_HOME:-}}
mkdir -p "$results"
native_stage=source_and_sdk_identity
# Record a precise stage/line/exit code, without printing environment values
# or commands that could later contain credentials. EXIT retains diagnostics.
trap 'native_exit=$?; printf "{\"stage\":\"%s\",\"line\":%s,\"exitCode\":%s}\n" "$native_stage" "$LINENO" "$native_exit" > "$results/failure.json"; printf "Native API 24 smoke failed at stage %s (line %s, exit %s).\n" "$native_stage" "$LINENO" "$native_exit" >&2; exit "$native_exit"' ERR
[[ -n "$sdk_root" && -d "$sdk_root" ]]
[[ "$SOURCE_SHA" =~ ^[0-9a-f]{40}$ && "$BACKEND_SHA" =~ ^[0-9a-f]{40}$ ]]
[[ $(git -C "$mobile_root" rev-parse HEAD) == "$SOURCE_SHA" ]]
[[ $(git -C "$backend_root" rev-parse HEAD) == "$BACKEND_SHA" ]]
export PATH="$sdk_root/platform-tools:$sdk_root/emulator:$sdk_root/cmdline-tools/latest/bin:$PATH"
export ANDROID_SERIAL=emulator-5554
container_id=''
fixture_pid=''
emulator_pid=''
cleanup() {
  local result=$?
  trap - EXIT
  cat /proc/meminfo > "$results/host-memory-final.txt" 2>&1 || true
  if [[ -n "$emulator_pid" ]]; then
    timeout 15 adb logcat -d -v threadtime > "$results/logcat.txt" 2>&1 || true
    timeout 15 adb shell cat /proc/meminfo > "$results/emulator-memory-final.txt" 2>&1 || true
    timeout 15 adb shell dumpsys meminfo com.matterapp.online.qa > "$results/meminfo-final.txt" 2>&1 || true
    timeout 15 adb shell dumpsys connectivity > "$results/connectivity-final.txt" 2>&1 || true
    timeout 15 adb emu kill >/dev/null 2>&1 || true
    kill "$emulator_pid" 2>/dev/null || true
  fi
  if [[ -n "$fixture_pid" ]]; then kill "$fixture_pid" 2>/dev/null || true; fi
  if [[ -n "$container_id" ]]; then
    docker logs "$container_id" > "$results/mongo.log" 2>&1 || true
    docker rm -fv "$container_id" >/dev/null 2>&1 || true
  fi
  exit "$result"
}
trap cleanup EXIT

# The API and image identifiers are fixed; SDK package revisions and APK hash
# are retained below so an emulator-image refresh is visible in the evidence.
system_image='system-images;android-24;google_apis;x86_64'
native_stage=install_and_list_sdk
timeout 480 sdkmanager --install 'platform-tools' 'emulator' 'build-tools;37.0.0' "$system_image" > "$results/sdk-install.log" 2>&1
sdkmanager --list_installed > "$results/sdk-packages.txt"
native_stage=host_kvm_acceleration
source "$mobile_root/.github/scripts/native-kvm.sh"
prepare_native_kvm "$results"
native_stage=create_and_discover_avd
source "$mobile_root/.github/scripts/native-avd.sh"
prepare_native_avd "$system_image" "$results"
native_stage=boot_emulator
cat /proc/meminfo > "$results/host-memory-before.txt"
# A fixed 2 GiB fixture tests the oldest API independently. Retain its actual
# memory below; this configured amount is not a physical-device memory claim.
printf '{"androidApi":24,"memoryMiB":2048,"cores":2}\n' > "$results/emulator-configuration.json"
emulator -avd matter-native-recovery -port 5554 -no-window -no-audio -no-boot-anim -no-snapshot -wipe-data \
  -gpu swiftshader_indirect -memory 2048 -cores 2 -camera-back emulated -camera-front none > "$results/emulator.log" 2>&1 &
emulator_pid=$!
timeout 180 adb wait-for-device
for attempt in {1..90}; do
  if [[ $(timeout 10 adb shell getprop sys.boot_completed | tr -d '\r') == 1 ]]; then break; fi
  kill -0 "$emulator_pid"
  sleep 2
done
[[ $(timeout 10 adb shell getprop sys.boot_completed | tr -d '\r') == 1 ]]
native_stage=rooted_emulator_and_page_size
adb root > "$results/adb-root.txt"
timeout 30 adb wait-for-device
[[ $(adb shell id -u | tr -d '\r') == 0 ]]
[[ $(adb shell getprop ro.kernel.qemu | tr -d '\r') == 1 ]]
python3 - "$mobile_root/scripts/native-driver-api24.py" > "$results/android-page-size.txt" <<'PY'
import importlib.util, subprocess, sys
spec = importlib.util.spec_from_file_location('api24_page_size', sys.argv[1])
api24 = importlib.util.module_from_spec(spec)
spec.loader.exec_module(api24)
raw = subprocess.check_output(['adb', '-s', api24.SERIAL, 'exec-out', 'cat', '/proc/self/auxv'], timeout=10)
print(api24.parse_api24_auxv_page_size(raw))
PY
adb shell getprop ro.build.fingerprint > "$results/android-image-fingerprint.txt"
[[ $(tr -d '\r\n' < "$results/android-page-size.txt") == 4096 ]]
[[ $(adb shell getprop ro.build.version.sdk | tr -d '\r\n') == 24 ]]
adb shell cat /proc/meminfo > "$results/emulator-memory-before.txt"
# This is the separate oldest-API smoke; the strict 16 KiB job is unchanged.
adb shell settings put global window_animation_scale 0
adb shell settings put global transition_animation_scale 0
adb shell settings put global animator_duration_scale 0
adb shell settings put system screen_off_timeout 1800000
adb shell input keyevent 82
adb shell wm size 1080x1920
adb shell wm density 320

# Match the existing actual-HTTP fixtures: a fresh, loopback-only Mongo replica.
# It is deleted on exit and the fixture additionally uses a random database.
native_stage=disposable_backend_fixture
mongo_image='mongo:7.0@sha256:41e8195b2791692695e1dc9bd21cd51d0a3af05fff8ace9304a5c1acf94f1ae1'
container_id=$(docker run -d -p 127.0.0.1:27017:27017 "$mongo_image" --bind_ip_all --replSet reporting)
mongo() { timeout 15 docker exec "$container_id" mongosh --quiet --eval "$1"; }
for attempt in {1..30}; do
  if mongo 'quit(db.adminCommand({ping:1}).ok === 1 ? 0 : 1)' >/dev/null 2>&1; then break; fi
  sleep 2
done
mongo 'quit(rs.initiate({_id:"reporting",members:[{_id:0,host:"127.0.0.1:27017"}]}).ok === 1 ? 0 : 1)' > "$results/mongo-init.txt"
for attempt in {1..30}; do
  if mongo 'quit(db.hello().isWritablePrimary ? 0 : 1)' >/dev/null 2>&1; then break; fi
  sleep 2
done
mongo 'const h=db.hello(); const names=db.adminCommand({listDatabases:1,nameOnly:true}).databases.map(x=>x.name); quit(h.setName==="reporting" && h.isWritablePrimary && names.every(n=>["admin","config","local"].includes(n)) ? 0 : 1)'
docker image inspect "$mongo_image" --format '{{json .RepoDigests}}' > "$results/mongo-image.txt"
(
  cd "$backend_root/server"
  NODE_ENV=test REPORTING_TEST_MONGO_URI='mongodb://127.0.0.1:27017/driver_reports_ci?directConnection=true' \
    DRIVER_FIXTURE_PORT=4011 node --require ./testing/loopback-only.cjs scripts/driver-sync-fixture.js
) > "$results/fixture.log" 2>&1 &
fixture_pid=$!
for attempt in {1..45}; do
  if curl --max-time 2 --fail --silent http://127.0.0.1:4011/__fixture__/info >/dev/null; then break; fi
  kill -0 "$fixture_pid"
  sleep 1
done
curl --max-time 3 --fail --silent http://127.0.0.1:4011/__fixture__/info >/dev/null

native_stage=native_api24_recovery_journey
python3 "$mobile_root/scripts/native-driver-api24.py" \
  --apk-dir "$artifact_dir" --results "$results" \
  --aapt "$sdk_root/build-tools/37.0.0/aapt" --source-sha "$SOURCE_SHA" --backend-sha "$BACKEND_SHA"
# A successful command with no complete journey receipt must still fail the job.
native_stage=verify_complete_journey_receipt
python3 - "$mobile_root/scripts/native-driver-api24.py" "$results/journey.json" "$SOURCE_SHA" "$BACKEND_SHA" <<'PY'
import importlib.util, json, sys
spec=importlib.util.spec_from_file_location('api24_receipt', sys.argv[1])
api24=importlib.util.module_from_spec(spec)
spec.loader.exec_module(api24)
with open(sys.argv[2]) as receipt:
    api24.validate_finished_report(json.load(receipt), sys.argv[3], sys.argv[4])
PY
