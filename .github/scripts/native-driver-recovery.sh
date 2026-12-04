#!/usr/bin/env bash
# Disposable hosted emulator only. Reuses the caller's APK; never builds or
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
trap 'native_exit=$?; printf "{\"stage\":\"%s\",\"line\":%s,\"exitCode\":%s}\n" "$native_stage" "$LINENO" "$native_exit" > "$results/failure.json"; printf "Native recovery failed at stage %s (line %s, exit %s).\n" "$native_stage" "$LINENO" "$native_exit" >&2; exit "$native_exit"' ERR
journey_mode=${NATIVE_JOURNEY_MODE:-recovery}
case "$journey_mode" in
  recovery) ;;
  upgrade) [[ -d "${NATIVE_BASELINE_ARTIFACT_DIR:-}" ]] ;;
  *) printf '%s\n' 'Unknown native journey entry point; refusing to run.' >&2; exit 2 ;;
esac
[[ -n "$sdk_root" && -d "$sdk_root" ]]
[[ "$SOURCE_SHA" =~ ^[0-9a-f]{40}$ && "$BACKEND_SHA" =~ ^[0-9a-f]{40}$ ]]
[[ $(git -C "$mobile_root" rev-parse HEAD) == "$SOURCE_SHA" ]]
[[ $(git -C "$backend_root" rev-parse HEAD) == "$BACKEND_SHA" ]]
export PATH="$sdk_root/platform-tools:$sdk_root/emulator:$sdk_root/cmdline-tools/latest/bin:$PATH"
export ANDROID_SERIAL=emulator-5554
container_id=''
fixture_pid=''
web_pid=''
redis_container=''
emulator_pid=''
cleanup() {
  local result=$?
  trap - EXIT
  if [[ -n "$emulator_pid" ]]; then
    timeout 15 adb logcat -d -v threadtime > "$results/logcat.txt" 2>&1 || true
    timeout 15 adb shell dumpsys meminfo com.matterapp.online.qa > "$results/meminfo-final.txt" 2>&1 || true
    timeout 15 adb shell cat /proc/meminfo > "$results/emulator-meminfo-final.txt" 2>&1 || true
    timeout 15 adb shell dumpsys connectivity > "$results/connectivity-final.txt" 2>&1 || true
    timeout 15 adb emu kill >/dev/null 2>&1 || true
    kill "$emulator_pid" 2>/dev/null || true
  fi
  if [[ -n "$web_pid" ]]; then kill "$web_pid" 2>/dev/null || true; fi
  if [[ -n "$redis_container" ]]; then docker rm -fv "$redis_container" >/dev/null 2>&1 || true; fi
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
system_image='system-images;android-36;google_apis_ps16k;x86_64'
native_stage=install_and_list_sdk
timeout 480 sdkmanager --install 'platform-tools' 'emulator' 'build-tools;36.1.0' "$system_image" > "$results/sdk-install.log" 2>&1
sdkmanager --list_installed > "$results/sdk-packages.txt"
native_stage=host_kvm_acceleration
source "$mobile_root/.github/scripts/native-kvm.sh"
prepare_native_kvm "$results"
native_stage=create_and_discover_avd
source "$mobile_root/.github/scripts/native-avd.sh"
prepare_native_avd "$system_image" "$results"
native_stage=boot_emulator
qa_back_camera=none
if [[ ${PAIRED_COLLECTIONS_BROWSER:-0} == 1 ]]; then qa_back_camera=virtualscene; fi
# The API36 Google16KiB image killed both Gboard and a foreground QA process
# during first boot at2048MiB. Use4096MiB consistently for this software gate;
# retain diagnostics rather than treating emulator RAM as a fleet acceptance.
cat /proc/meminfo > "$results/host-meminfo-before-boot.txt"
printf '%s\n' '{"emulatorMemoryMiB":4096,"cores":2,"scope":"hosted API36 fixture, not a physical-phone RAM threshold"}' > "$results/emulator-resources.json"
emulator -avd matter-native-recovery -port 5554 -no-window -no-audio -no-boot-anim -no-snapshot -wipe-data \
  -gpu swiftshader_indirect -memory 4096 -cores 2 -camera-back "$qa_back_camera" -camera-front none > "$results/emulator.log" 2>&1 &
emulator_pid=$!
timeout 180 adb wait-for-device
for attempt in {1..90}; do
  if [[ $(timeout 10 adb shell getprop sys.boot_completed | tr -d '\r') == 1 ]]; then break; fi
  kill -0 "$emulator_pid"
  sleep 2
done
[[ $(timeout 10 adb shell getprop sys.boot_completed | tr -d '\r') == 1 ]]
native_stage=rooted_emulator_and_page_size
source "$mobile_root/.github/scripts/native-adb-root.sh"
prepare_native_adb_root "$results"
[[ $(timeout 10 adb shell getprop sys.boot_completed | tr -d '\r') == 1 ]]
[[ $(adb shell id -u | tr -d '\r') == 0 ]]
[[ $(adb shell getprop ro.kernel.qemu | tr -d '\r') == 1 ]]
adb shell cat /proc/meminfo > "$results/emulator-meminfo-after-boot.txt"
cat /proc/meminfo > "$results/host-meminfo-after-boot.txt"
adb shell getconf PAGE_SIZE > "$results/android-page-size.txt"
adb shell getprop ro.build.fingerprint > "$results/android-image-fingerprint.txt"
[[ $(tr -d '\r\n' < "$results/android-page-size.txt") == 16384 ]]
# Test real 16 KiB compatibility, without Android's per-app compatibility mode
# masking incompatible native libraries in the target-36 QA build.
adb shell setprop bionic.linker.16kb.app_compat.enabled false
adb shell setprop pm.16kb.app_compat.disabled true
[[ $(adb shell getprop bionic.linker.16kb.app_compat.enabled | tr -d '\r') == false ]]
[[ $(adb shell getprop pm.16kb.app_compat.disabled | tr -d '\r') == true ]]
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

if [[ ${PAIRED_COLLECTIONS_BROWSER:-0} == 1 ]]; then
  native_stage=driver_namespace_cross_process
  redis_container=$(docker run -d -p 127.0.0.1:16379:6379 redis:7-alpine)
  for attempt in {1..20}; do
    if docker exec "$redis_container" redis-cli ping | grep -qx PONG; then break; fi
    sleep 1
  done
  node "$backend_root/server/tests/driverNamespaceRedis.mjs" > "$results/driver-namespace.txt"
  native_stage=paired_compiled_collections
  node "$backend_root/server/tests/collectionsPaired.browser.cjs" > "$results/web-run.log" 2>&1 &
  web_pid=$!
fi

native_stage=native_app_recovery_journey
if [[ "$journey_mode" == upgrade ]]; then
  python3 "$mobile_root/scripts/native-upgrade-retention.py" \
    --apk-dir "$artifact_dir" --baseline-dir "$NATIVE_BASELINE_ARTIFACT_DIR" --results "$results" \
    --aapt "$sdk_root/build-tools/36.1.0/aapt" --apksigner "$sdk_root/build-tools/36.1.0/apksigner" \
    --source-sha "$SOURCE_SHA" --backend-sha "$BACKEND_SHA"
  native_stage=verify_complete_upgrade_receipt
  python3 - "$results/journey.json" <<'PY'
import json, sys
report=json.load(open(sys.argv[1]))
assert report['status']=='passed' and report['skipped']==0
assert len(report['steps'])==14 and all(step['status']=='passed' for step in report['steps'])
assert report['baseline']['apkSha256']=='affed7e3bd75e097595ce754c54c0f7d66bb360d5b9d3f4a498ac66af82be387'
assert report['baseline']['signerSha256']==report['candidate']['signerSha256']
assert report['baselineReadSyntheticPhoto'] and report['baselineReadSyntheticGps']
assert report['candidateRecoveredPendingEvidence'] and report['sameApplicationUid']
assert report['receipt']['noBagTimelineCount']==report['receipt']['photoReceiptCount']==report['receipt']['gpsReceiptCount']==report['receipt']['manualHistoryCount']==1
assert report['receipt']['warehouseReceiptCreated'] is False and report['receipt']['refundCreated'] is False
PY
  exit 0
fi
python3 "$mobile_root/scripts/native-driver-recovery.py" \
  --apk-dir "$artifact_dir" --results "$results" \
  --aapt "$sdk_root/build-tools/36.1.0/aapt" --source-sha "$SOURCE_SHA" --backend-sha "$BACKEND_SHA"
# A successful command with no complete journey receipt must still fail the job.
native_stage=verify_complete_journey_receipt
python3 - "$results/journey.json" <<'PY'
import json, os, sys
report=json.load(open(sys.argv[1]))
assert report['status']=='passed' and report['skipped']==0
paired=os.environ.get('PAIRED_COLLECTIONS_BROWSER')=='1'
assert len(report['steps'])==(16 if paired else 15) and all(step['status']=='passed' for step in report['steps'])
if paired:
    assert report['steps'][-1]['name']=='paired_multi_bag'
assert report['receipt']['timelineCount']==1
assert report['manualCameraPermissionDenied'] is True
assert report['manualReceipt']['historyCount']==1 and report['manualReceipt']['custodyVersion']==2
assert report['manualReceipt']['eventId']==report['nativeManualPending']['eventId']
assert report['manualReceipt']['occurredAt']==report['nativeManualPending']['occurredAt']
PY

if [[ -n "$web_pid" ]]; then
  native_stage=verify_paired_collections_render
  wait "$web_pid"
  web_pid=''
  [[ -s "$results/web-foreground.json" && -s "$results/web-multibag.json" && -s "$results/phone-multibag-complete.json" ]]
fi
