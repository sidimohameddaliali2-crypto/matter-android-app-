//! Slint shell. HTTP and photo work run on worker threads. The UI thread only
//! reads a published snapshot. The 401 handler must not lock `AppStore`: the
//! worker that is inside an HTTP call already holds that mutex.

use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde_json::{json, Value};
use slint::{ComponentHandle, ModelRc, SharedString, Timer, TimerMode, VecModel, Weak};

use matter_core::api::{ApiClient, UreqTransport, DEFAULT_API_BASE_URL};
use matter_core::auth_session::AuthSession;
use matter_core::bag_id::{is_bag_code, to_bag_resource_id, to_bag_scan_code};
use matter_core::domain::{self, delivery_id, is_collection};
use matter_core::offline_sync::OfflineSync;
use matter_core::photo_storage::persist_proof_photo;
use matter_core::route_navigator::{
    self, bag_tag_label, eta_seconds, maneuver_kind, progress_along, Navigator, Phase, Stop,
    COMPLETION_FIX_TIMEOUT_MS, GPS_DISTANCE_INTERVAL_M, GPS_TIME_INTERVAL_MS,
    INITIAL_FIX_TIMEOUT_MS,
};
use matter_core::route_progress::LatLng;
use matter_core::services::{delivery, driver, new_delivery_notification};
use matter_core::storage::{FileJsonStore, KeyValueStore};
use matter_core::store::{AppStore, DeliveriesState, NotificationsState};
use matter_core::uae_time::is_available_delivery_day;

const HANDLED_NOTIFICATION: &str = "handledNotification";

slint::include_modules!();

struct Ctx {
    ui: Weak<AppWindow>,
    store: Arc<Mutex<AppStore>>,
    auth: Arc<AuthSession>,
    api: Arc<ApiClient>,
    sync: Arc<OfflineSync>,
    storage: Arc<dyn KeyValueStore>,
    docs: PathBuf,
    extra: Mutex<Extra>,
}

#[derive(Clone)]
struct Extra {
    view: DeliveriesState,
    notes: NotificationsState,
    user: Option<Value>,
    profile: Option<Value>,
    auth_loading: bool,
    search: String,
    status_tab: String,
    selected_id: Option<String>,
    photo_uri: Option<String>,
    bag_code: Option<String>,
    bags: Vec<(String, String)>,
    qr_mode: String,
    nav: Navigator,
    fix: Option<LatLng>,
    stops: Vec<Stop>,
    address_text: String,
    maps_url: String,
    two_gis_url: String,
    submitting: bool,
    fail_busy: bool,
    retrying: bool,
    bag_busy: bool,
    change_busy: bool,
    camera_busy: bool,
    qr_busy: bool,
    login_busy: bool,
    route_location_error: String,
    off_route: bool,
    /// Deliveries already announced. `None` is the first fetch, which does not notify.
    seen_delivery_count: Option<usize>,
    location_send_busy: bool,
}

struct KeptTimers {
    qr: Timer,
    location: Timer,
    taps: Timer,
}

impl KeptTimers {
    /// The timers only exist so their callbacks stay scheduled for `ui.run()`.
    fn keep_alive(&self) {
        let _ = (&self.qr, &self.location, &self.taps);
    }
}

pub fn start_host() {
    launch();
}

#[cfg(target_os = "android")]
pub fn start_android(app: slint::android::AndroidApp) {
    if let Err(err) = slint::android::init(app.clone()) {
        eprintln!("slint android init failed: {err}");
        return;
    }
    crate::platform::install_android_app(app.clone());
    crate::platform::location::install(app);
    crate::platform::notify::ensure_channel();
    launch();
}

fn launch() {
    let ui = match AppWindow::new() {
        Ok(ui) => ui,
        Err(err) => {
            eprintln!("window: {err}");
            return;
        }
    };
    let ctx = build_ctx(ui.as_weak());
    wire(&ui, &ctx);
    let boot_ctx = Arc::clone(&ctx);
    std::thread::spawn(move || boot(&boot_ctx));
    let timers = start_timers(&ctx);
    timers.keep_alive();
    if let Err(err) = ui.run() {
        eprintln!("ui run: {err}");
    }
    drop(timers);
}

fn build_ctx(ui: Weak<AppWindow>) -> Arc<Ctx> {
    let docs = crate::platform::files_dir().join("matter-driver");
    let _ = std::fs::create_dir_all(&docs);
    let storage: Arc<dyn KeyValueStore> = Arc::new(FileJsonStore::new(docs.join("matter-kv.json")));
    let api = Arc::new(ApiClient::new(
        DEFAULT_API_BASE_URL,
        Arc::new(UreqTransport),
        Arc::clone(&storage),
    ));
    let sync = Arc::new(OfflineSync::new(Arc::clone(&storage), Arc::clone(&api)));
    let store = Arc::new(Mutex::new(AppStore::new(
        Arc::clone(&api),
        Arc::clone(&sync),
    )));
    let auth = AuthSession::new(Arc::clone(&storage), Arc::clone(&api), Arc::clone(&sync));
    // Logout runs on the HTTP thread. Reset the store on the UI thread afterwards.
    auth.install_unauthorized_handler();
    Arc::new(Ctx {
        ui,
        store,
        auth,
        api,
        sync,
        storage,
        docs,
        extra: Mutex::new(Extra::default()),
    })
}

impl Default for Extra {
    fn default() -> Self {
        Self {
            view: DeliveriesState {
                deliveries: Vec::new(),
                all_deliveries: Vec::new(),
                history: Vec::new(),
                meta: None,
                loading: false,
                error: None,
                show_today_only: true,
                completed_deliveries: Vec::new(),
                sync_queue: Vec::new(),
                sync_status: "idle".to_string(),
                sync_error: None,
            },
            notes: NotificationsState { items: Vec::new() },
            user: None,
            profile: None,
            auth_loading: true,
            search: String::new(),
            status_tab: "pending".to_string(),
            selected_id: None,
            photo_uri: None,
            bag_code: None,
            bags: Vec::new(),
            qr_mode: "delivery".to_string(),
            nav: Navigator::new(),
            fix: None,
            stops: Vec::new(),
            address_text: String::new(),
            maps_url: String::new(),
            two_gis_url: String::new(),
            submitting: false,
            fail_busy: false,
            retrying: false,
            bag_busy: false,
            change_busy: false,
            camera_busy: false,
            qr_busy: false,
            login_busy: false,
            route_location_error: String::new(),
            off_route: false,
            seen_delivery_count: None,
            location_send_busy: false,
        }
    }
}

fn wire(ui: &AppWindow, ctx: &Arc<Ctx>) {
    let state = ui.global::<AppState>();
    state.on_sign_in({
        let ctx = Arc::clone(ctx);
        move || sign_in(&ctx)
    });
    state.on_refresh_dashboard({
        let ctx = Arc::clone(ctx);
        move || spawn(&ctx, refresh)
    });
    state.on_refresh_deliveries({
        let ctx = Arc::clone(ctx);
        move || spawn(&ctx, refresh)
    });
    state.on_toggle_today({
        let ctx = Arc::clone(ctx);
        move || {
            lock(&ctx.store).toggle_show_today_only();
            publish(&ctx);
        }
    });
    state.on_set_status_tab({
        let ctx = Arc::clone(ctx);
        move |tab| {
            lock(&ctx.extra).status_tab = tab.to_string();
            repaint(&ctx);
        }
    });
    state.on_search_changed({
        let ctx = Arc::clone(ctx);
        move |text| {
            lock(&ctx.extra).search = text.to_string();
            repaint(&ctx);
        }
    });
    state.on_open_delivery({
        let ctx = Arc::clone(ctx);
        move |id| open_delivery(&ctx, &id)
    });
    state.on_open_next({
        let ctx = Arc::clone(ctx);
        move || {
            let id = next_delivery_id(&lock(&ctx.extra));
            if let Some(id) = id {
                open_delivery(&ctx, &id);
            }
        }
    });
    state.on_back({
        let ctx = Arc::clone(ctx);
        move || set_tab(&ctx, "deliveries")
    });
    state.on_copy_address({
        let ctx = Arc::clone(ctx);
        move || copy_address(&ctx)
    });
    state.on_open_maps({
        let ctx = Arc::clone(ctx);
        move || open_saved_url(&ctx, true)
    });
    state.on_open_two_gis({
        let ctx = Arc::clone(ctx);
        move || open_saved_url(&ctx, false)
    });
    state.on_acknowledge({
        let ctx = Arc::clone(ctx);
        move || spawn(&ctx, acknowledge)
    });
    state.on_complete_delivery({
        let ctx = Arc::clone(ctx);
        move || open_camera(&ctx)
    });
    state.on_open_fail({
        let ctx = Arc::clone(ctx);
        move || {
            with_ui(&ctx, |ui| {
                ui.global::<AppState>().set_details_step(ss("fail"));
            });
        }
    });
    state.on_cancel_fail({
        let ctx = Arc::clone(ctx);
        move || {
            with_ui(&ctx, |ui| {
                ui.global::<AppState>().set_details_step(ss("details"));
            });
        }
    });
    state.on_pick_fail_reason({
        let ctx = Arc::clone(ctx);
        move |reason| {
            with_ui(&ctx, |ui| ui.global::<AppState>().set_fail_reason(reason));
        }
    });
    state.on_report_failed({
        let ctx = Arc::clone(ctx);
        move || {
            let (reason, note) = with_ui(&ctx, |ui| {
                let state = ui.global::<AppState>();
                (
                    state.get_fail_reason().to_string(),
                    state.get_fail_note().to_string(),
                )
            })
            .unwrap_or_default();
            if reason.is_empty() {
                return;
            }
            lock(&ctx.extra).fail_busy = true;
            repaint(&ctx);
            let ctx = Arc::clone(&ctx);
            std::thread::spawn(move || report_failed(&ctx, reason, note));
        }
    });
    state.on_retry_delivery({
        let ctx = Arc::clone(ctx);
        move || {
            lock(&ctx.extra).retrying = true;
            repaint(&ctx);
            spawn(&ctx, retry_delivery);
        }
    });
    state.on_back_to_list({
        let ctx = Arc::clone(ctx);
        move || {
            set_tab(&ctx, "deliveries");
            spawn(&ctx, refresh);
        }
    });
    state.on_camera_grant({
        let ctx = Arc::clone(ctx);
        move || grant_camera(&ctx)
    });
    state.on_camera_shutter({
        let ctx = Arc::clone(ctx);
        move || spawn(&ctx, shutter)
    });
    state.on_camera_retake({
        let ctx = Arc::clone(ctx);
        move || retake(&ctx)
    });
    state.on_camera_use({
        let ctx = Arc::clone(ctx);
        move || {
            lock(&ctx.extra).camera_busy = true;
            repaint(&ctx);
            spawn(&ctx, use_photo);
        }
    });
    state.on_camera_close({
        let ctx = Arc::clone(ctx);
        move || close_camera(&ctx)
    });
    state.on_toggle_camera_flash({
        let ctx = Arc::clone(ctx);
        move || toggle_camera_flash(&ctx)
    });
    state.on_qr_grant({
        let ctx = Arc::clone(ctx);
        move || grant_qr(&ctx)
    });
    state.on_qr_submit({
        let ctx = Arc::clone(ctx);
        move || submit_manual_code(&ctx)
    });
    state.on_qr_close({
        let ctx = Arc::clone(ctx);
        move || close_qr(&ctx)
    });
    state.on_toggle_qr_flash({
        let ctx = Arc::clone(ctx);
        move || toggle_qr_flash(&ctx)
    });
    state.on_open_bag_scan({
        let ctx = Arc::clone(ctx);
        move || {
            lock(&ctx.extra).qr_mode = "bag".to_string();
            show(&ctx, "qr");
            grant_qr(&ctx);
        }
    });
    state.on_bag_add_manual({
        let ctx = Arc::clone(ctx);
        move || add_manual_bag(&ctx)
    });
    state.on_bag_remove({
        let ctx = Arc::clone(ctx);
        move |id| {
            lock(&ctx.extra)
                .bags
                .retain(|(bag, _)| bag != &id.to_string());
            repaint(&ctx);
        }
    });
    state.on_bag_clear({
        let ctx = Arc::clone(ctx);
        move || {
            lock(&ctx.extra).bags.clear();
            repaint(&ctx);
        }
    });
    state.on_bag_done({
        let ctx = Arc::clone(ctx);
        move || {
            lock(&ctx.extra).bag_busy = true;
            repaint(&ctx);
            spawn(&ctx, return_bags);
        }
    });
    state.on_route_start({
        let ctx = Arc::clone(ctx);
        move || spawn(&ctx, route_start)
    });
    state.on_route_retry_location({
        let ctx = Arc::clone(ctx);
        move || spawn(&ctx, route_start)
    });
    state.on_route_arrived({
        let ctx = Arc::clone(ctx);
        move || {
            lock(&ctx.extra).nav.arrive();
            repaint(&ctx);
        }
    });
    state.on_route_complete({
        let ctx = Arc::clone(ctx);
        move || {
            let id = lock(&ctx.extra).stops.first().map(|stop| stop.id.clone());
            if let Some(id) = id {
                crate::platform::location::stop_watch();
                open_delivery(&ctx, &id);
                open_camera(&ctx);
            }
        }
    });
    state.on_route_end({
        let ctx = Arc::clone(ctx);
        move || end_route(&ctx)
    });
    state.on_route_maps({
        let ctx = Arc::clone(ctx);
        move || open_route_maps(&ctx)
    });
    state.on_route_retry_directions({
        let ctx = Arc::clone(ctx);
        move || spawn(&ctx, retry_directions)
    });
    state.on_open_bell({
        let ctx = Arc::clone(ctx);
        move || {
            lock(&ctx.store).mark_all_read();
            with_ui(&ctx, |ui| {
                ui.global::<AppState>().set_notifications_open(true);
            });
            publish(&ctx);
        }
    });
    state.on_close_bell({
        let ctx = Arc::clone(ctx);
        move || {
            with_ui(&ctx, |ui| {
                ui.global::<AppState>().set_notifications_open(false);
            });
        }
    });
    state.on_open_note({
        let ctx = Arc::clone(ctx);
        move |id| open_note(&ctx, &id)
    });
    state.on_ask_sign_out({
        let ctx = Arc::clone(ctx);
        move || {
            with_ui(&ctx, |ui| {
                ui.global::<AppState>().set_sign_out_confirm(true);
            });
        }
    });
    state.on_cancel_sign_out({
        let ctx = Arc::clone(ctx);
        move || {
            with_ui(&ctx, |ui| {
                ui.global::<AppState>().set_sign_out_confirm(false);
            });
        }
    });
    state.on_confirm_sign_out({
        let ctx = Arc::clone(ctx);
        move || spawn(&ctx, sign_out)
    });
    state.on_open_tab({
        let ctx = Arc::clone(ctx);
        move |tab| set_tab(&ctx, &tab)
    });
    state.on_open_returns({
        let ctx = Arc::clone(ctx);
        move || set_tab(&ctx, "bag-return")
    });
}

fn start_timers(ctx: &Arc<Ctx>) -> KeptTimers {
    let qr = Timer::default();
    qr.start(TimerMode::Repeated, Duration::from_millis(400), {
        let ctx = Arc::clone(ctx);
        move || poll_qr(&ctx)
    });
    let location = Timer::default();
    location.start(
        TimerMode::Repeated,
        Duration::from_millis(GPS_TIME_INTERVAL_MS),
        {
            let ctx = Arc::clone(ctx);
            move || poll_location(&ctx)
        },
    );
    let taps = Timer::default();
    taps.start(TimerMode::Repeated, Duration::from_secs(1), {
        let ctx = Arc::clone(ctx);
        move || {
            if let Some(payload) = crate::platform::notify::poll_tap() {
                let ctx = Arc::clone(&ctx);
                std::thread::spawn(move || handle_tap(&ctx, payload));
            }
        }
    });
    KeptTimers { qr, location, taps }
}

fn boot(ctx: &Ctx) {
    let outcome = ctx.auth.check_auth();
    if outcome.reset_store {
        lock(&ctx.store).reset_session();
    }
    if outcome.session.user.is_some() {
        register_push(ctx);
        refresh(ctx);
    } else {
        publish(ctx);
    }
}

fn sign_in(ctx: &Arc<Ctx>) {
    let Some((email, password)) = with_ui(ctx, |ui| {
        let state = ui.global::<AppState>();
        (
            state.get_email().to_string(),
            state.get_password().to_string(),
        )
    }) else {
        return;
    };
    if email.trim().is_empty() || password.is_empty() {
        with_ui(ctx, |ui| {
            ui.global::<AppState>()
                .set_login_error(ss("Please enter both email and password"));
        });
        return;
    }
    lock(&ctx.extra).login_busy = true;
    with_ui(ctx, |ui| {
        let state = ui.global::<AppState>();
        state.set_login_busy(true);
        state.set_login_error(ss(""));
        state.set_login_button(ss("Signing in..."));
    });
    let email = email.trim().to_string();
    let ctx = Arc::clone(ctx);
    std::thread::spawn(move || login(&ctx, email, password));
}

fn login(ctx: &Ctx, email: String, password: String) {
    let result = ctx.auth.login(&email, &password);
    lock(&ctx.extra).login_busy = false;
    match result {
        Ok(outcome) => {
            if outcome.reset_store {
                lock(&ctx.store).reset_session();
            }
            register_push(ctx);
            refresh(ctx);
        }
        Err(err) => {
            let message = if err.message.is_empty() {
                "Sign in failed".to_string()
            } else {
                err.message
            };
            publish(ctx);
            post(ctx, move |ui| {
                let state = ui.global::<AppState>();
                state.set_login_busy(false);
                state.set_login_button(ss("Sign in"));
                state.set_login_error(ss(message));
            });
        }
    }
}

fn sign_out(ctx: &Ctx) {
    let outcome = ctx.auth.logout();
    if outcome.reset_store {
        lock(&ctx.store).reset_session();
    }
    {
        let mut extra = lock(&ctx.extra);
        extra.nav.end_route();
        extra.stops.clear();
        extra.fix = None;
        extra.selected_id = None;
        extra.seen_delivery_count = None;
    }
    release_devices();
    publish(ctx);
    post(ctx, |ui| {
        ui.global::<AppState>().set_sign_out_confirm(false)
    });
}

fn refresh(ctx: &Ctx) {
    let session = ctx.auth.snapshot();
    let Some(driver) = account_driver_id(&session.driver_profile, &session.user) else {
        lock(&ctx.store).deliveries.error = Some("Sign in again to load deliveries.".to_string());
        publish(ctx);
        return;
    };
    let was_in = ctx.auth.snapshot().user.is_some();
    let _ = lock(&ctx.store).fetch_driver_deliveries(&driver);
    if session_dropped(ctx, was_in) {
        return;
    }
    let _ = lock(&ctx.store).process_sync_queue();
    if session_dropped(ctx, was_in) {
        return;
    }
    publish(ctx);
}

fn acknowledge(ctx: &Ctx) {
    let Some(id) = lock(&ctx.extra).selected_id.clone() else {
        return;
    };
    lock(&ctx.extra).change_busy = true;
    publish(ctx);
    let was_in = ctx.auth.snapshot().user.is_some();
    match delivery::acknowledge_change(&ctx.api, &id) {
        Ok(_) => {
            let mut store = lock(&ctx.store);
            if let Some(delivery) = store
                .deliveries
                .deliveries
                .iter_mut()
                .find(|delivery| delivery_id(delivery).as_deref() == Some(id.as_str()))
            {
                if let Some(flag) = delivery
                    .get_mut("changeFlag")
                    .and_then(Value::as_object_mut)
                {
                    flag.insert("active".to_string(), json!(false));
                }
            }
            drop(store);
        }
        Err(err) => {
            post(ctx, move |ui| {
                ui.global::<AppState>().set_detail_error(ss(err.message));
            });
        }
    }
    lock(&ctx.extra).change_busy = false;
    if !session_dropped(ctx, was_in) {
        publish(ctx);
    }
}

fn report_failed(ctx: &Ctx, reason: String, note: String) {
    let Some(id) = lock(&ctx.extra).selected_id.clone() else {
        lock(&ctx.extra).fail_busy = false;
        publish(ctx);
        return;
    };
    let proof = json!({
        "timestamp": domain::iso_now(),
        "failReason": reason,
        "note": note.trim(),
    });
    let was_in = ctx.auth.snapshot().user.is_some();
    match lock(&ctx.store).update_delivery_status(&id, "cancelled", Some(&proof)) {
        Ok(value) => show_done(ctx, "failed", value.get("queued") == Some(&json!(true))),
        Err(message) => {
            post(ctx, move |ui| {
                ui.global::<AppState>().set_detail_error(ss(message))
            });
        }
    }
    lock(&ctx.extra).fail_busy = false;
    if !session_dropped(ctx, was_in) {
        publish(ctx);
    }
}

fn retry_delivery(ctx: &Ctx) {
    let Some(id) = lock(&ctx.extra).selected_id.clone() else {
        return;
    };
    let was_in = ctx.auth.snapshot().user.is_some();
    match lock(&ctx.store).update_delivery_status(&id, "pending", None) {
        Ok(_) => {}
        Err(message) => post(ctx, move |ui| {
            ui.global::<AppState>().set_detail_error(ss(message))
        }),
    }
    lock(&ctx.extra).retrying = false;
    if !session_dropped(ctx, was_in) {
        publish(ctx);
    }
}

fn shutter(ctx: &Ctx) {
    lock(&ctx.extra).camera_busy = true;
    publish(ctx);
    match crate::platform::camera::capture_jpeg() {
        Ok(path) => {
            let mut extra = lock(&ctx.extra);
            extra.photo_uri = Some(path);
            extra.camera_busy = false;
        }
        Err(message) => {
            lock(&ctx.extra).camera_busy = false;
            post(ctx, move |ui| {
                ui.global::<AppState>().set_camera_error(ss(message))
            });
        }
    }
    publish(ctx);
}

fn use_photo(ctx: &Ctx) {
    let Some(source) = lock(&ctx.extra).photo_uri.clone() else {
        lock(&ctx.extra).camera_busy = false;
        post(ctx, |ui| {
            ui.global::<AppState>()
                .set_camera_error(ss("Take a photo first"));
        });
        publish(ctx);
        return;
    };
    let compressed =
        match crate::platform::camera::compress_proof(&source, &ctx.docs.to_string_lossy()) {
            Ok(path) => path,
            Err(message) if message == "android-only" => source.clone(),
            Err(message) => {
                lock(&ctx.extra).camera_busy = false;
                post(ctx, move |ui| {
                    ui.global::<AppState>().set_camera_error(ss(message))
                });
                publish(ctx);
                return;
            }
        };
    match persist_proof_photo(&ctx.docs, std::path::Path::new(&compressed)) {
        Ok(photo) => {
            let mut extra = lock(&ctx.extra);
            extra.photo_uri = Some(photo.uri);
            extra.camera_busy = false;
            extra.qr_mode = "delivery".to_string();
            extra.qr_busy = false;
        }
        Err(err) => {
            lock(&ctx.extra).camera_busy = false;
            post(ctx, move |ui| {
                ui.global::<AppState>()
                    .set_camera_error(ss(err.to_string()));
            });
            publish(ctx);
            return;
        }
    }
    publish(ctx);
    show(ctx, "qr");
    crate::platform::qr::start();
}

fn retake(ctx: &Ctx) {
    let uri = lock(&ctx.extra).photo_uri.take();
    if let Some(uri) = uri {
        matter_core::photo_storage::delete_photo_file(&uri);
    }
    crate::platform::camera::release();
    publish(ctx);
}

fn close_camera(ctx: &Ctx) {
    crate::platform::camera::release();
    show(ctx, "delivery-details");
}

fn submit_manual_code(ctx: &Arc<Ctx>) {
    let manual = with_ui(ctx, |ui| {
        ui.global::<AppState>().get_qr_manual().to_string()
    })
    .unwrap_or_default();
    accept_code(ctx, &manual);
}

fn accept_code(ctx: &Arc<Ctx>, raw: &str) {
    if !is_bag_code(raw) {
        post(ctx, |ui| {
            let state = ui.global::<AppState>();
            state.set_qr_status(ss("Scan a code or type the bag id."));
            state.set_qr_status_kind(ss("invalid"));
        });
        return;
    }
    if lock(&ctx.extra).qr_mode == "bag" {
        add_bag(ctx, raw);
        crate::platform::qr::stop();
        show(ctx, "bag-return");
        return;
    }
    let code = to_bag_scan_code(raw);
    if lock(&ctx.extra).qr_busy {
        return;
    }
    lock(&ctx.extra).qr_busy = true;
    lock(&ctx.extra).bag_code = Some(code.clone());
    publish(ctx);
    let ctx = Arc::clone(ctx);
    std::thread::spawn(move || finish_delivery(&ctx, Some(code)));
}

fn finish_delivery(ctx: &Ctx, bag_id: Option<String>) {
    let Some(id) = lock(&ctx.extra).selected_id.clone() else {
        lock(&ctx.extra).qr_busy = false;
        publish(ctx);
        return;
    };
    let photo = lock(&ctx.extra).photo_uri.clone();
    let location = completion_location();
    let generation = ctx.sync.get_session_generation();
    if generation != ctx.sync.get_session_generation() {
        fail_completion(ctx, "Session changed. Please try again.");
        return;
    }
    let photo_url = match photo.as_deref() {
        Some(uri) if uri.starts_with("http://") || uri.starts_with("https://") => {
            Some(uri.to_string())
        }
        Some(uri) => match upload_local(ctx, uri) {
            Ok(url) => Some(url),
            Err(err) if err.is_retryable() => {
                queue_photo_completion(
                    ctx,
                    &id,
                    uri,
                    bag_id.as_deref(),
                    location.as_ref(),
                    generation,
                );
                return;
            }
            Err(err) => {
                fail_completion(ctx, &err.message);
                return;
            }
        },
        None => None,
    };
    if ctx.sync.get_session_generation() != generation {
        fail_completion(ctx, "Session changed. Please try again.");
        return;
    }
    let proof = proof_body(bag_id.as_deref(), photo_url.as_deref());
    let was_in = ctx.auth.snapshot().user.is_some();
    match lock(&ctx.store).complete_delivery(
        &id,
        &proof,
        photo_url.as_deref(),
        bag_id.as_deref(),
        location.as_ref(),
    ) {
        Ok(value) => {
            crate::platform::qr::stop();
            show_done(ctx, "delivered", value.get("queued") == Some(&json!(true)));
        }
        Err(message) => fail_completion(ctx, &message),
    }
    lock(&ctx.extra).qr_busy = false;
    lock(&ctx.extra).submitting = false;
    if !session_dropped(ctx, was_in) {
        publish(ctx);
    }
}

fn upload_local(ctx: &Ctx, uri: &str) -> Result<String, matter_core::api::ApiError> {
    let photo = delivery::PhotoInput::File {
        uri: uri.to_string(),
        file_name: Some("delivery-photo.jpg".to_string()),
        mime: Some("image/jpeg".to_string()),
        bytes: None,
    };
    let token = ctx.storage.get("token").ok().flatten();
    delivery::upload_photo(&ctx.api, &photo, Some(token))
}

fn queue_photo_completion(
    ctx: &Ctx,
    id: &str,
    uri: &str,
    bag_id: Option<&str>,
    location: Option<&Value>,
    generation: u64,
) {
    let mut data = json!({
        "photo": { "uri": uri },
        "proof": proof_body(bag_id, None),
    });
    if let Some(bag_id) = bag_id.filter(|value| !value.is_empty()) {
        data["bagId"] = json!(bag_id);
    }
    if let Some(location) = location {
        data["location"] = location.clone();
    }
    match ctx
        .sync
        .add_to_sync_queue(id, "completeDeliveryWithPhoto", &data, Some(generation))
    {
        Ok(item) => {
            lock(&ctx.store).record_queued_action(&item);
            crate::platform::qr::stop();
            show_done(ctx, "delivered", true);
        }
        Err(err) => fail_completion(
            ctx,
            &format!("Could not save offline. Please try again: {err}"),
        ),
    }
    lock(&ctx.extra).qr_busy = false;
    publish(ctx);
}

fn fail_completion(ctx: &Ctx, message: &str) {
    lock(&ctx.extra).qr_busy = false;
    let message = message.to_string();
    post(ctx, move |ui| {
        let state = ui.global::<AppState>();
        state.set_qr_status(ss(message));
        state.set_qr_status_kind(ss("invalid"));
        state.set_qr_busy(false);
    });
}

fn show_done(ctx: &Ctx, kind: &str, queued: bool) {
    let failed = kind == "failed";
    let title = if failed {
        "Could not deliver"
    } else {
        "Delivered"
    };
    let sync = if queued {
        "Saved on this phone"
    } else {
        "Synced to ops"
    };
    post(ctx, move |ui| {
        let state = ui.global::<AppState>();
        state.set_screen(ss("delivery-details"));
        state.set_details_step(ss("done"));
        state.set_done_title(ss(title));
        state.set_done_failed(failed);
        state.set_done_offline(queued);
        state.set_done_sync(ss(sync));
        state.set_qr_busy(false);
        state.set_submitting(false);
    });
}

fn proof_body(bag_id: Option<&str>, photo_url: Option<&str>) -> Value {
    let verified = bag_id.map(|value| !value.is_empty()).unwrap_or(false);
    let mut proof = json!({
        "timestamp": domain::iso_now(),
        "type": if verified { "qr_and_photo" } else { "photo_only" },
        "verified": verified,
        "bagId": bag_id.filter(|value| !value.is_empty()),
        "images": photo_url.map(|url| vec![url]).unwrap_or_default(),
        "deliveryMethod": if verified { "qr_verified" } else { "photo_only" },
        "qrSkipped": !verified,
        "notes": if verified {
            "Delivery verified with QR code"
        } else {
            "Driver completed delivery without QR code"
        },
    });
    if let Some(url) = photo_url {
        proof["photoUrl"] = json!(url);
    }
    proof
}

fn completion_location() -> Option<Value> {
    let granted = crate::platform::location::request_permission();
    if !granted && !crate::platform::location::has_permission() {
        return None;
    }
    crate::platform::location::current_fix(COMPLETION_FIX_TIMEOUT_MS)
        .map(|fix| json!({ "lat": fix.latitude, "lng": fix.longitude }))
}

fn return_bags(ctx: &Ctx) {
    let bags = lock(&ctx.extra).bags.clone();
    let was_in = ctx.auth.snapshot().user.is_some();
    let mut failed = Vec::new();
    let mut error = None;
    for (bag, _) in &bags {
        if let Err(message) = lock(&ctx.store).return_bag(bag, None, None) {
            failed.push(bag.clone());
            error = Some(message);
        }
        if session_dropped(ctx, was_in) {
            return;
        }
    }
    {
        let mut extra = lock(&ctx.extra);
        if failed.is_empty() {
            extra.bags.clear();
        } else {
            extra
                .bags
                .retain(|(id, _)| failed.iter().any(|failed_id| failed_id == id));
        }
        extra.bag_busy = false;
    }
    publish(ctx);
    if let Some(message) = error {
        post(ctx, move |ui| {
            ui.global::<AppState>().set_bag_message(ss(message))
        });
    }
}

fn route_start(ctx: &Ctx) {
    lock(&ctx.extra).route_location_error.clear();
    publish(ctx);
    let granted = crate::platform::location::request_permission()
        || crate::platform::location::has_permission();
    if !granted {
        post(ctx, |ui| {
            ui.global::<AppState>().set_route_phase(ss("denied"))
        });
        return;
    }
    let Some(fix) = crate::platform::location::current_fix(INITIAL_FIX_TIMEOUT_MS) else {
        lock(&ctx.extra).route_location_error = "Could not read your location.".to_string();
        publish(ctx);
        return;
    };
    {
        let mut extra = lock(&ctx.extra);
        extra.fix = Some(to_latlng(fix));
        extra.nav.start();
        extra.route_location_error.clear();
    }
    crate::platform::location::start_watch(GPS_TIME_INTERVAL_MS, GPS_DISTANCE_INTERVAL_M);
    publish(ctx);
    retry_directions(ctx);
}

fn retry_directions(ctx: &Ctx) {
    let (driver, fix, dest, gen) = {
        let mut extra = lock(&ctx.extra);
        let Some(driver) = account_driver_id(&extra.profile, &extra.user) else {
            extra.nav.directions_error = Some("Driver profile not loaded.".to_string());
            extra.nav.directions_loading = false;
            drop(extra);
            repaint(ctx);
            return;
        };
        let Some(fix) = extra.fix else {
            return;
        };
        let Some(dest) = extra.stops.first().cloned() else {
            return;
        };
        let Some(gen) = extra
            .nav
            .begin_fetch(true, &dest.id, fix, domain::unix_ms_now())
        else {
            return;
        };
        (driver, fix, dest, gen)
    };
    let points = json!([
        { "lat": fix.latitude, "lng": fix.longitude },
        { "lat": dest.latitude, "lng": dest.longitude }
    ]);
    match driver::get_route_directions(&ctx.api, &driver, &points) {
        Ok(body) => lock(&ctx.extra)
            .nav
            .finish_fetch_ok(gen, directions_root(body)),
        Err(_) => lock(&ctx.extra).nav.finish_fetch_err(gen),
    }
    publish(ctx);
}

fn end_route(ctx: &Ctx) {
    lock(&ctx.extra).nav.end_route();
    crate::platform::location::stop_watch();
    set_tab(ctx, "dashboard");
}

fn handle_tap(ctx: &Ctx, payload: Value) {
    let id = text_at(&payload, "id");
    if !id.is_empty() {
        let seen = ctx.storage.get(HANDLED_NOTIFICATION).ok().flatten();
        if seen.as_deref() == Some(id.as_str()) {
            return;
        }
        let _ = ctx.storage.set(HANDLED_NOTIFICATION, &id);
    }
    let title = text_at(&payload, "title");
    let body = text_at(&payload, "body");
    let kind = text_at(&payload, "type");
    let delivery = text_at(&payload, "deliveryId");
    lock(&ctx.store).add_notification(
        Some(id.as_str()).filter(|value| !value.is_empty()),
        Some(title.as_str()).filter(|value| !value.is_empty()),
        Some(body.as_str()),
        Some(kind.as_str()).filter(|value| !value.is_empty()),
        Some(delivery.as_str()).filter(|value| !value.is_empty()),
        true,
    );
    publish(ctx);
    if delivery.is_empty() || kind == "delivery_removed" {
        return;
    }
    open_delivery(ctx, &delivery);
}

fn poll_qr(ctx: &Arc<Ctx>) {
    let on_qr = with_ui(ctx, |ui| ui.global::<AppState>().get_screen() == "qr").unwrap_or(false);
    if !on_qr {
        crate::platform::qr::stop();
        return;
    }
    if lock(&ctx.extra).qr_busy {
        return;
    }
    let Some(code) = crate::platform::qr::poll_code() else {
        return;
    };
    accept_code(ctx, &code);
}

fn poll_location(ctx: &Arc<Ctx>) {
    let Some(fix) = crate::platform::location::poll_fix() else {
        return;
    };
    let start_send = {
        let mut extra = lock(&ctx.extra);
        let position = to_latlng(fix);
        extra.fix = Some(position);
        extra.off_route = extra.nav.note_position(position);
        let start =
            extra.nav.phase == Phase::Driving && extra.off_route && !extra.location_send_busy;
        if start {
            extra.location_send_busy = true;
        }
        start
    };
    repaint(ctx);
    if start_send {
        let ctx = Arc::clone(ctx);
        std::thread::spawn(move || {
            send_location(&ctx);
            lock(&ctx.extra).location_send_busy = false;
        });
    }
}

fn send_location(ctx: &Ctx) {
    let should_fetch = {
        let mut extra = lock(&ctx.extra);
        let Some(dest_id) = extra.stops.first().map(|stop| stop.id.clone()) else {
            return;
        };
        let Some(fix) = extra.fix else {
            return;
        };
        extra
            .nav
            .begin_fetch(false, &dest_id, fix, domain::unix_ms_now())
    };
    if should_fetch.is_some() {
        retry_directions(ctx);
    }
}

fn publish(ctx: &Ctx) {
    let session = ctx.auth.snapshot();
    let (view, notes) = {
        let store = lock(&ctx.store);
        (store.deliveries.clone(), store.notifications.clone())
    };
    let (refetch, done, fresh) = {
        let mut extra = lock(&ctx.extra);
        extra.view = view;
        extra.notes = notes;
        extra.user = session.user;
        extra.profile = session.driver_profile;
        extra.auth_loading = session.loading;
        let count = extra.view.deliveries.len();
        let fresh = match extra.seen_delivery_count {
            Some(previous) if count > previous => Some((count - previous) as u32),
            _ => None,
        };
        extra.seen_delivery_count = Some(count);
        extra.stops =
            route_navigator::build_stops(&extra.view.deliveries, &extra.view.completed_deliveries);
        let active = extra.stops.first().map(|stop| stop.id.clone());
        let has_fix = extra.fix.is_some();
        let refetch = extra.nav.on_stops_changed(active.as_deref(), has_fix);
        let done = extra.nav.phase == Phase::Done;
        (refetch, done, fresh)
    };
    if done {
        crate::platform::location::stop_watch();
    }
    repaint(ctx);
    if let Some(count) = fresh {
        if let Some((title, body)) = new_delivery_notification(count) {
            crate::platform::notify::show_local(&title, &body, "new_deliveries", count as i32);
        }
    }
    if refetch {
        retry_directions(ctx);
    }
}

fn repaint(ctx: &Ctx) {
    let snap = lock(&ctx.extra).clone();
    post(ctx, move |ui| apply(ui, &snap));
}

fn apply(ui: &AppWindow, snap: &Extra) {
    let state = ui.global::<AppState>();
    apply_session(ui, snap);
    apply_dashboard(&state, snap);
    apply_list(&state, snap);
    apply_detail(&state, snap);
    apply_camera(&state, snap);
    apply_bags(&state, snap);
    apply_route(&state, snap);
    apply_profile(&state, snap);
    apply_notes(&state, snap);
}

fn apply_session(ui: &AppWindow, snap: &Extra) {
    let state = ui.global::<AppState>();
    let screen = state.get_screen().to_string();
    if snap.user.is_none() {
        if snap.auth_loading && !snap.login_busy {
            state.set_screen(ss("loading"));
        } else if screen != "login" {
            state.set_screen(ss("login"));
        }
        state.set_login_busy(snap.login_busy);
        if !snap.login_busy {
            state.set_login_button(ss("Sign in"));
        }
        return;
    }
    if screen == "loading" || screen == "login" {
        state.set_screen(ss("dashboard"));
        state.set_active_tab(ss("dashboard"));
    }
}

fn apply_dashboard(state: &AppState, snap: &Extra) {
    let hour = crate::platform::system::local_hour();
    let name = domain::display_name(snap.user.as_ref(), snap.profile.as_ref());
    state.set_greeting(ss(format!("{},\n{name}", domain::greeting_word(hour))));
    let stats = shift_stats(snap);
    state.set_shift_line(ss(format!(
        "{} of {} delivery done",
        stats.delivered, stats.today
    )));
    let ratio = if stats.today == 0 {
        0.0
    } else {
        stats.delivered as f32 / stats.today as f32
    };
    state.set_shift_ratio(ratio);
    state.set_shift_percent(ss(format!("{}%", (ratio * 100.0).round() as i32)));
    state.set_pending_count(stats.pending as i32);
    state.set_delivered_count(stats.delivered as i32);
    state.set_collection_count(stats.collection as i32);
    state.set_unread_count(unread(snap) as i32);
    state.set_unread_label(ss(if unread(snap) == 0 {
        String::new()
    } else {
        format!("{} unread", unread(snap))
    }));
    if let Some(next) = next_delivery(snap) {
        state.set_next_visible(true);
        state.set_next_id(ss(delivery_id(&next).unwrap_or_default()));
        state.set_next_title(ss(domain::customer_name(&next)));
        let zone = domain::customer_zone(&next);
        state.set_next_zone_visible(zone != "Zone \u{2014}");
        state.set_next_zone(ss(zone));
        state.set_next_address(ss(domain::customer_address(&next)));
        state.set_next_time(ss(timing_label(&next)));
    } else {
        state.set_next_visible(false);
    }
}

fn apply_list(state: &AppState, snap: &Extra) {
    state.set_show_today(snap.view.show_today_only);
    state.set_today_label(ss(if snap.view.show_today_only {
        "Today only"
    } else {
        "All days"
    }));
    state.set_status_tab(ss(&snap.status_tab));
    state.set_list_loading(snap.view.loading);
    let rows = filtered_rows(snap);
    state.set_list_empty(rows.is_empty());
    state.set_empty_title(ss(format!("No {} deliveries", snap.status_tab)));
    state.set_empty_subtitle(ss(snap
        .view
        .error
        .clone()
        .unwrap_or_else(|| "Pull to refresh to check for new assignments".to_string())));
    let stats = list_stats(snap);
    state.set_pending_tab(ss(format!("Pending · {}", stats.pending)));
    state.set_collection_tab(ss(format!("Collection · {}", stats.collection)));
    state.set_delivered_tab(ss(format!("Delivered · {}", stats.delivered)));
    state.set_failed_tab(ss(format!("Failed · {}", stats.failed)));
    if let Some(error) = &snap.view.sync_error {
        state.set_sync_line(ss(error));
        state.set_sync_is_error(true);
    } else if snap.view.sync_status == "syncing" {
        state.set_sync_line(ss("Syncing…"));
        state.set_sync_is_error(false);
    } else {
        let pending = snap
            .view
            .sync_queue
            .iter()
            .filter(|item| item.get("status").and_then(Value::as_str) != Some("synced"))
            .count();
        state.set_sync_line(ss(if pending == 0 {
            "Synced".to_string()
        } else {
            format!("{pending} saved on this phone")
        }));
        state.set_sync_is_error(false);
    }
    state.set_rows(model(rows));
}

fn apply_detail(state: &AppState, snap: &Extra) {
    state.set_submitting(snap.submitting || snap.qr_busy);
    state.set_fail_busy(snap.fail_busy);
    state.set_retrying(snap.retrying);
    state.set_change_busy(snap.change_busy);
    let Some(delivery) = selected(snap) else {
        if snap.selected_id.is_some() {
            state.set_details_step(ss("missing"));
        }
        return;
    };
    let id = delivery_id(&delivery).unwrap_or_default();
    state.set_detail_stop(ss(stop_number(&delivery).unwrap_or_else(|| "•".to_string())));
    state.set_detail_name(ss(domain::customer_name(&delivery)));
    state.set_detail_zone(ss(domain::customer_zone(&delivery)));
    state.set_detail_address(ss(domain::customer_address(&delivery)));
    state.set_detail_window(ss(timing_label(&delivery)));
    state.set_detail_phone(ss(phone_of(&delivery)));
    let bags = domain::bags_assigned(&delivery);
    state.set_detail_bags(ss(format!("{bags} bags")));
    let collection = is_collection(&delivery);
    let display = delivery
        .get("displayStatus")
        .and_then(Value::as_str)
        .unwrap_or("pending");
    let (label, kind) = if collection && display == "pending" {
        ("Collection", "collection")
    } else if display == "delivered" {
        ("Delivered", "delivered")
    } else if display == "cancelled" {
        ("Failed", "failed")
    } else {
        ("Pending", "pending")
    };
    state.set_detail_status(ss(label));
    state.set_detail_kind(ss(kind));
    state.set_is_failed(display == "cancelled");
    state.set_is_delivered(display == "delivered");
    let lines = address_lines(&delivery);
    let copy_text = if lines.is_empty() {
        domain::customer_address(&delivery)
    } else {
        lines
            .iter()
            .map(|line| line.1.clone())
            .collect::<Vec<_>>()
            .join(", ")
    };
    state.set_address_lines(model(
        lines
            .into_iter()
            .map(|(label, value)| AddressLine {
                label: ss(label),
                value: ss(value),
            })
            .collect(),
    ));
    let _ = (id, copy_text);
    let coords = gps_of(&delivery);
    let address = domain::customer_address(&delivery);
    let maps = coords
        .map(|(lat, lng)| crate::platform::intents::google_maps_url(lat, lng))
        .unwrap_or_default();
    let two = crate::platform::intents::two_gis_url(coords, Some(address.as_str()));
    state.set_maps_enabled(!maps.is_empty());
    state.set_two_gis_enabled(!two.is_empty());
    let flag = delivery.get("changeFlag");
    let active = flag
        .and_then(|flag| flag.get("active"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    state.set_change_active(active);
    state.set_change_note(ss(flag
        .and_then(|flag| flag.get("note"))
        .and_then(Value::as_str)
        .unwrap_or("")));
    let instructions = delivery
        .get("customer")
        .and_then(|customer| customer.get("specialInstructions"))
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .or_else(|| delivery.get("specialInstructions").and_then(Value::as_str))
        .unwrap_or("");
    state.set_instructions_visible(!instructions.is_empty());
    state.set_instructions(ss(instructions));
    let _ = snap.address_text;
}

fn apply_camera(state: &AppState, snap: &Extra) {
    state.set_camera_busy(snap.camera_busy);
    let photo = snap.photo_uri.clone().unwrap_or_default();
    state.set_camera_has_photo(!photo.is_empty());
    state.set_camera_photo(ss(photo));
    state.set_qr_busy(snap.qr_busy);
    state.set_qr_mode(ss(&snap.qr_mode));
    if snap.qr_mode == "bag" {
        state.set_qr_title(ss("Scan returned bag"));
        state.set_qr_instruction(ss("Position the bag QR code within the frame"));
    } else {
        state.set_qr_title(ss("Scan Bag QR Code"));
        state.set_qr_instruction(ss(
            "Position the bag QR code within the frame to complete delivery",
        ));
    }
}

fn apply_bags(state: &AppState, snap: &Extra) {
    state.set_bag_busy(snap.bag_busy);
    state.set_bag_count(snap.bags.len() as i32);
    state.set_bag_empty(snap.bags.is_empty());
    state.set_bag_done_label(ss(format!("Done - Return {} Bags", snap.bags.len())));
    state.set_bag_rows(model(
        snap.bags
            .iter()
            .map(|(id, subtitle)| BagRow {
                id: ss(id),
                subtitle: ss(subtitle),
            })
            .collect(),
    ));
}

fn apply_route(state: &AppState, snap: &Extra) {
    let phase = match snap.nav.phase {
        Phase::Idle if snap.stops.is_empty() => "empty",
        Phase::Idle => "idle",
        Phase::Driving => "driving",
        Phase::Arrived => "arrived",
        Phase::Done => "done",
    };
    let current = state.get_route_phase().to_string();
    if current != "denied" || phase != "idle" {
        state.set_route_phase(ss(phase));
    }
    state.set_route_phase_label(ss(match phase {
        "driving" => "En route",
        "arrived" => "Arrived",
        "done" => "Done",
        "empty" => "No stops",
        "denied" => "Location off",
        _ => "Not started",
    }));
    state.set_route_subtitle(ss(format!("{} stops left", snap.stops.len())));
    state.set_route_summary(ss(if snap.stops.is_empty() {
        "No stops with a map pin".to_string()
    } else {
        format!("{} stops ready", snap.stops.len())
    }));
    state.set_route_can_start(!snap.stops.is_empty() && snap.nav.phase == Phase::Idle);
    state.set_route_start_label(ss("Start route"));
    state.set_route_location_error(ss(&snap.route_location_error));
    state.set_route_loading(snap.nav.directions_loading);
    state.set_route_error(ss(if snap.off_route {
        "Off route. Recalculating…"
    } else {
        snap.nav.directions_error.as_deref().unwrap_or("")
    }));
    state.set_route_stops(model(snap.stops.iter().map(route_row).collect()));
    if let Some(stop) = snap.stops.first() {
        state.set_route_stop_name(ss(&stop.name));
        state.set_route_stop_address(ss(&stop.addr));
        state.set_route_stop_number(ss(stop.stop_number.to_string()));
        state.set_route_bags(ss(bag_tag_label(stop.bags, &stop.bag_type)));
        state.set_route_kind(ss(&stop.kind));
        state.set_route_note(ss(&stop.note));
        state.set_route_note_visible(!stop.note.is_empty());
        state.set_route_maps_enabled(stop.latitude != 0.0 || stop.longitude != 0.0);
        state.set_route_action(ss(if stop.kind == "collection" {
            "Scan collection & complete"
        } else {
            "Scan bags & complete"
        }));
        if let Some(progress) = snap.fix.and_then(|fix| {
            snap.nav
                .directions
                .as_ref()
                .and_then(|directions| progress_along(fix, directions))
        }) {
            state.set_route_banner(snap.nav.phase == Phase::Driving);
            state.set_route_maneuver(ss(maneuver_kind(&progress.maneuver)));
            state.set_route_instruction(ss(&progress.step_text));
            state.set_route_distance(ss(format_meters(progress.distance_left_in_leg)));
            let eta = eta_seconds(
                progress.distance_left_in_leg,
                progress.leg_distance_meters,
                progress.leg_duration_seconds,
            );
            state.set_route_eta(ss(format_eta(eta)));
            state.set_route_left(ss(format_meters(progress.distance_left_in_leg)));
            state.set_route_eta_visible(true);
        } else {
            state.set_route_banner(false);
            state.set_route_eta_visible(false);
        }
    } else {
        state.set_route_maps_enabled(false);
        state.set_route_banner(false);
    }
}

fn apply_profile(state: &AppState, snap: &Extra) {
    let name = domain::display_name(snap.user.as_ref(), snap.profile.as_ref());
    state.set_profile_name(ss(&name));
    state.set_profile_initials(ss(domain::initials(&name)));
    state.set_profile_driver_id(ss(
        account_driver_id(&snap.profile, &snap.user).unwrap_or_else(|| "N/A".to_string())
    ));
    state.set_profile_phone(ss(field(snap, &["phone", "mobile", "phoneNumber"])));
    state.set_profile_zone(ss(field(snap, &["zone", "area"])));
    state.set_profile_vehicle(ss(field(
        snap,
        &["vehicle", "vehicleNumber", "vehicleType"],
    )));
    state.set_profile_shift(ss(field(snap, &["shift", "shiftTime"])));
    state.set_profile_sync(ss(snap.view.sync_error.clone().unwrap_or_else(|| {
        if snap.view.sync_status == "syncing" {
            "Syncing…".to_string()
        } else {
            "Just now".to_string()
        }
    })));
}

fn apply_notes(state: &AppState, snap: &Extra) {
    let notes = snap.notes.items.iter().map(note_row).collect::<Vec<_>>();
    state.set_notes_empty(notes.is_empty());
    state.set_notes(model(notes));
}

fn open_delivery(ctx: &Ctx, id: &str) {
    lock(&ctx.extra).selected_id = Some(id.to_string());
    show(ctx, "delivery-details");
    with_ui(ctx, |ui| {
        let state = ui.global::<AppState>();
        state.set_details_step(ss("details"));
        state.set_detail_error(ss(""));
        state.set_active_tab(ss("deliveries"));
    });
    remember_address(ctx);
    repaint(ctx);
}

fn remember_address(ctx: &Ctx) {
    let mut extra = lock(&ctx.extra);
    let Some(delivery) = selected(&extra) else {
        return;
    };
    let lines = address_lines(&delivery);
    extra.address_text = if lines.is_empty() {
        domain::customer_address(&delivery)
    } else {
        lines
            .into_iter()
            .map(|(_, value)| value)
            .collect::<Vec<_>>()
            .join(", ")
    };
    let coords = gps_of(&delivery);
    extra.maps_url = coords
        .map(|(lat, lng)| crate::platform::intents::google_maps_url(lat, lng))
        .unwrap_or_default();
    extra.two_gis_url =
        crate::platform::intents::two_gis_url(coords, Some(extra.address_text.as_str()));
}

fn copy_address(ctx: &Ctx) {
    let text = lock(&ctx.extra).address_text.clone();
    if text.is_empty() {
        return;
    }
    if let Err(message) = crate::platform::clipboard::copy(&text) {
        post(ctx, move |ui| {
            ui.global::<AppState>().set_detail_error(ss(message))
        });
        return;
    }
    with_ui(ctx, |ui| ui.global::<AppState>().set_address_copied(true));
    let ui = ctx.ui.clone();
    Timer::single_shot(Duration::from_millis(1500), move || {
        if let Some(ui) = ui.upgrade() {
            ui.global::<AppState>().set_address_copied(false);
        }
    });
}

fn open_saved_url(ctx: &Ctx, maps: bool) {
    let url = {
        let extra = lock(&ctx.extra);
        if maps {
            extra.maps_url.clone()
        } else {
            extra.two_gis_url.clone()
        }
    };
    if url.is_empty() || !crate::platform::intents::open_url(&url) {
        post(ctx, |ui| {
            ui.global::<AppState>()
                .set_detail_error(ss("Could not open maps."));
        });
    }
}

fn open_route_maps(ctx: &Ctx) {
    let Some(stop) = lock(&ctx.extra).stops.first().cloned() else {
        return;
    };
    let url = crate::platform::intents::google_maps_url(stop.latitude, stop.longitude);
    if !crate::platform::intents::open_url(&url) {
        post(ctx, |ui| {
            ui.global::<AppState>()
                .set_route_error(ss("Could not open maps."))
        });
    }
}

fn open_camera(ctx: &Ctx) {
    show(ctx, "camera");
    grant_camera(ctx);
}

fn grant_camera(ctx: &Ctx) {
    let granted = crate::platform::perms::request(&["android.permission.CAMERA"]);
    with_ui(ctx, move |ui| {
        let state = ui.global::<AppState>();
        state.set_camera_granted(granted);
        if !granted {
            state.set_camera_error(ss("Camera permission is unavailable on this device."));
        }
    });
}

fn grant_qr(ctx: &Ctx) {
    let granted = crate::platform::perms::request(&["android.permission.CAMERA"]);
    with_ui(ctx, move |ui| {
        let state = ui.global::<AppState>();
        state.set_qr_granted(granted);
        if granted {
            state.set_qr_status(ss(""));
            state.set_qr_status_kind(ss("idle"));
        } else {
            state.set_qr_status(ss("Camera permission is unavailable on this device."));
            state.set_qr_status_kind(ss("invalid"));
        }
    });
    if granted {
        // Camera2 open waits up to a few seconds. Keep that off the UI thread.
        std::thread::spawn(|| {
            crate::platform::qr::start();
        });
    }
}

fn close_qr(ctx: &Ctx) {
    crate::platform::qr::stop();
    let mode = lock(&ctx.extra).qr_mode.clone();
    show(
        ctx,
        if mode == "bag" {
            "bag-return"
        } else {
            "delivery-details"
        },
    );
}

fn toggle_camera_flash(ctx: &Ctx) {
    let on = with_ui(ctx, |ui| {
        let state = ui.global::<AppState>();
        let on = !state.get_camera_flash();
        state.set_camera_flash(on);
        on
    })
    .unwrap_or(false);
    crate::platform::camera::set_torch(on);
}

fn toggle_qr_flash(ctx: &Ctx) {
    let on = with_ui(ctx, |ui| {
        let state = ui.global::<AppState>();
        let on = !state.get_qr_flash();
        state.set_qr_flash(on);
        on
    })
    .unwrap_or(false);
    crate::platform::qr::set_torch(on);
}

fn add_manual_bag(ctx: &Ctx) {
    let manual = with_ui(ctx, |ui| {
        ui.global::<AppState>().get_bag_manual().to_string()
    })
    .unwrap_or_default();
    add_bag(ctx, manual.trim());
}

fn add_bag(ctx: &Ctx, code: &str) {
    if !is_bag_code(code) {
        post(ctx, |ui| {
            ui.global::<AppState>()
                .set_bag_message(ss("Enter a bag id."))
        });
        return;
    }
    let code = to_bag_resource_id(code);
    let mut extra = lock(&ctx.extra);
    if extra.bags.iter().any(|(id, _)| id == &code) {
        return;
    }
    extra.bags.push((code, "Ready to return".to_string()));
    drop(extra);
    repaint(ctx);
}

fn open_note(ctx: &Ctx, id: &str) {
    let delivery = {
        let mut store = lock(&ctx.store);
        store.mark_one_read(id);
        store
            .notifications
            .items
            .iter()
            .find(|item| item.id == id)
            .and_then(|item| item.delivery_id.clone())
    };
    publish(ctx);
    if let Some(delivery) = delivery {
        open_delivery(ctx, &delivery);
        with_ui(ctx, |ui| {
            ui.global::<AppState>().set_notifications_open(false)
        });
    }
}

fn set_tab(ctx: &Ctx, tab: &str) {
    let screen = match tab {
        "dashboard" | "deliveries" | "bag-return" | "route" | "profile" => tab,
        _ => "dashboard",
    };
    if screen == "route" {
        let phase = lock(&ctx.extra).nav.phase;
        if phase == Phase::Driving || phase == Phase::Arrived {
            crate::platform::location::start_watch(GPS_TIME_INTERVAL_MS, GPS_DISTANCE_INTERVAL_M);
        }
    } else {
        crate::platform::location::stop_watch();
    }
    show(ctx, screen);
    with_ui(ctx, move |ui| {
        ui.global::<AppState>().set_active_tab(ss(screen))
    });
    if screen == "route" {
        publish(ctx);
    }
}

fn show(ctx: &Ctx, screen: &str) {
    let screen = screen.to_string();
    post(ctx, move |ui| {
        ui.global::<AppState>().set_screen(ss(screen))
    });
}

fn register_push(ctx: &Ctx) {
    let Some(session) = ctx.storage.get("token").ok().flatten() else {
        return;
    };
    let device = crate::platform::notify::current_token();
    ctx.auth
        .register_push_notifications(&session, device.as_deref(), "android");
    let _ = crate::platform::notify::request_permission();
}

fn session_dropped(ctx: &Ctx, was_in: bool) -> bool {
    if was_in && ctx.auth.snapshot().user.is_none() {
        release_devices();
        lock(&ctx.store).reset_session();
        {
            let mut extra = lock(&ctx.extra);
            extra.nav.end_route();
            extra.stops.clear();
            extra.fix = None;
            extra.seen_delivery_count = None;
        }
        publish(ctx);
        true
    } else {
        false
    }
}

fn release_devices() {
    crate::platform::location::stop_watch();
    crate::platform::qr::stop();
    crate::platform::camera::release();
}

fn selected(snap: &Extra) -> Option<Value> {
    let id = snap.selected_id.as_deref()?;
    snap.view
        .deliveries
        .iter()
        .find(|delivery| delivery_id(delivery).as_deref() == Some(id))
        .cloned()
}

fn next_delivery(snap: &Extra) -> Option<Value> {
    snap.view
        .deliveries
        .iter()
        .find(|delivery| {
            delivery.get("displayStatus").and_then(Value::as_str) == Some("pending")
                && !is_collection(delivery)
        })
        .cloned()
}

fn next_delivery_id(snap: &Extra) -> Option<String> {
    next_delivery(snap).and_then(|delivery| delivery_id(&delivery))
}

struct Counts {
    today: usize,
    delivered: usize,
    pending: usize,
    collection: usize,
    failed: usize,
}

fn shift_stats(snap: &Extra) -> Counts {
    let today_items: Vec<&Value> = snap
        .view
        .deliveries
        .iter()
        .filter(|delivery| scheduled_available(delivery))
        .collect();
    let collection = today_items
        .iter()
        .filter(|delivery| is_collection(delivery) && display_is(delivery, "pending"))
        .count();
    let normal: Vec<&&Value> = today_items
        .iter()
        .filter(|delivery| !is_collection(delivery))
        .collect();
    Counts {
        today: normal.len(),
        delivered: normal
            .iter()
            .filter(|delivery| display_is(delivery, "delivered"))
            .count(),
        pending: normal
            .iter()
            .filter(|delivery| display_is(delivery, "pending"))
            .count(),
        collection,
        failed: 0,
    }
}

fn list_stats(snap: &Extra) -> Counts {
    let base: Vec<&Value> = snap
        .view
        .deliveries
        .iter()
        .filter(|delivery| !snap.view.show_today_only || scheduled_available(delivery))
        .collect();
    let done = &snap.view.completed_deliveries;
    let collection = base
        .iter()
        .filter(|delivery| {
            is_collection(delivery) && display_is(delivery, "pending") && !completed(delivery, done)
        })
        .count();
    let normal: Vec<&&Value> = base
        .iter()
        .filter(|delivery| !is_collection(delivery))
        .collect();
    Counts {
        today: normal.len(),
        pending: normal
            .iter()
            .filter(|delivery| display_is(delivery, "pending") && !completed(delivery, done))
            .count(),
        delivered: normal
            .iter()
            .filter(|delivery| display_is(delivery, "delivered"))
            .count(),
        failed: normal
            .iter()
            .filter(|delivery| display_is(delivery, "cancelled"))
            .count(),
        collection,
    }
}

fn filtered_rows(snap: &Extra) -> Vec<StopRow> {
    let search = snap.search.trim().to_lowercase();
    snap.view
        .deliveries
        .iter()
        .filter(|delivery| !snap.view.show_today_only || scheduled_available(delivery))
        .filter(|delivery| tab_matches(delivery, &snap.status_tab, &snap.view.completed_deliveries))
        .filter(|delivery| search.is_empty() || search_hit(delivery, &search))
        .enumerate()
        .map(|(index, delivery)| stop_row(delivery, index))
        .collect()
}

fn tab_matches(delivery: &Value, tab: &str, completed: &[String]) -> bool {
    let display = delivery
        .get("displayStatus")
        .and_then(Value::as_str)
        .unwrap_or("");
    let collection = is_collection(delivery);
    let done = completed_id(delivery, completed);
    match tab {
        "collection" => collection && display == "pending" && !done,
        "pending" => display == "pending" && !collection && !done,
        "failed" => display == "cancelled" && !collection,
        _ => display == tab && !collection,
    }
}

fn search_hit(delivery: &Value, search: &str) -> bool {
    let customer = delivery.get("customer");
    let fields = [
        domain::customer_name(delivery),
        domain::customer_address(delivery),
        customer
            .and_then(|item| item.get("customerId"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        customer
            .and_then(|item| item.get("phone"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        delivery
            .get("customerId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        delivery
            .get("phone")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        delivery
            .get("customerPhone")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
    ];
    fields
        .iter()
        .any(|field| field.to_lowercase().contains(search))
}

fn stop_row(delivery: &Value, index: usize) -> StopRow {
    let display = delivery
        .get("displayStatus")
        .and_then(Value::as_str)
        .unwrap_or("pending");
    let collection = is_collection(delivery);
    let (label, kind) = if collection && display == "pending" {
        ("Collection", "collection")
    } else if display == "delivered" {
        ("Delivered", "delivered")
    } else if display == "cancelled" {
        ("Failed", "failed")
    } else {
        ("Pending", "pending")
    };
    let note = delivery.get("notes").and_then(Value::as_str).unwrap_or("");
    StopRow {
        id: ss(delivery_id(delivery).unwrap_or_default()),
        stop_number: ss(stop_number(delivery).unwrap_or_else(|| (index + 1).to_string())),
        name: ss(domain::customer_name(delivery)),
        zone: ss(domain::customer_zone(delivery)),
        address: ss(domain::customer_address(delivery)),
        bags_label: ss(format!("{} bags", domain::bags_assigned(delivery))),
        time_label: ss(timing_label(delivery)),
        note: ss(note),
        status_label: ss(label),
        status_kind: ss(kind),
        change_active: delivery
            .get("changeFlag")
            .and_then(|flag| flag.get("active"))
            .and_then(Value::as_bool)
            .unwrap_or(false),
    }
}

fn route_row(stop: &Stop) -> RouteStopRow {
    RouteStopRow {
        id: ss(&stop.id),
        stop_number: ss(stop.stop_number.to_string()),
        name: ss(&stop.name),
        address: ss(&stop.addr),
        bags_label: ss(bag_tag_label(stop.bags, &stop.bag_type)),
        kind: ss(&stop.kind),
        note: ss(&stop.note),
    }
}

fn note_row(item: &matter_core::store::NotificationItem) -> NoteRow {
    NoteRow {
        id: ss(&item.id),
        title: ss(&item.title),
        body: ss(&item.body),
        kind: ss(item.type_name.clone().unwrap_or_default()),
        time_label: ss(ago(item.received_at)),
        unread: !item.read,
        delivery_id: ss(item.delivery_id.clone().unwrap_or_default()),
    }
}

fn address_lines(delivery: &Value) -> Vec<(String, String)> {
    let raw = delivery
        .get("customer")
        .and_then(|customer| customer.get("addressDetails"))
        .or_else(|| delivery.get("addressDetails"));
    let Some(raw) = raw else {
        return Vec::new();
    };
    [
        (
            "Apartment",
            &[
                "areaApartment",
                "apartment",
                "Apartment",
                "apartmentNo",
                "flat",
                "unit",
            ][..],
        ),
        ("Area", &["area", "Area"][..]),
        ("Building", &["building", "Building", "buildingName"][..]),
        ("Floor", &["floor", "Floor"][..]),
        ("Street", &["street", "Street"][..]),
    ]
    .into_iter()
    .filter_map(|(label, keys)| {
        keys.iter()
            .find_map(|key| {
                raw.get(*key)
                    .and_then(Value::as_str)
                    .filter(|text| !text.is_empty())
                    .map(str::to_string)
            })
            .map(|value| (label.to_string(), value))
    })
    .collect()
}

fn scheduled_available(delivery: &Value) -> bool {
    delivery
        .get("scheduledTime")
        .and_then(Value::as_str)
        .is_some_and(|text| is_available_delivery_day(text, domain::unix_ms_now()))
}

fn display_is(delivery: &Value, status: &str) -> bool {
    delivery.get("displayStatus").and_then(Value::as_str) == Some(status)
}

fn completed(delivery: &Value, ids: &[String]) -> bool {
    completed_id(delivery, ids)
}

fn completed_id(delivery: &Value, ids: &[String]) -> bool {
    delivery_id(delivery).is_some_and(|id| ids.iter().any(|item| item == &id))
}

fn stop_number(delivery: &Value) -> Option<String> {
    ["stop", "sequence", "order"]
        .iter()
        .find_map(|key| json_text(delivery.get(*key)))
}

fn timing_label(delivery: &Value) -> String {
    if let Some(window) = delivery
        .get("deliveryTime")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
    {
        return window.to_string();
    }
    delivery
        .get("scheduledTime")
        .and_then(Value::as_str)
        .map(format_clock)
        .unwrap_or_else(|| "Time pending".to_string())
}

fn format_clock(raw: &str) -> String {
    let Some(time) = raw.split('T').nth(1) else {
        return if raw.is_empty() {
            "Time pending".to_string()
        } else {
            raw.to_string()
        };
    };
    let Some(hour) = time.get(0..2).and_then(|text| text.parse::<i32>().ok()) else {
        return raw.to_string();
    };
    let Some(minute) = time.get(3..5) else {
        return raw.to_string();
    };
    let total = hour * 60
        + minute.parse::<i32>().unwrap_or(0)
        + crate::platform::system::device_offset_minutes();
    let mins = total.rem_euclid(24 * 60);
    let hour = mins / 60;
    let minute = mins % 60;
    let suffix = if hour >= 12 { "PM" } else { "AM" };
    let hour12 = match hour % 12 {
        0 => 12,
        value => value,
    };
    format!("{hour12}:{minute:02} {suffix}")
}

fn phone_of(delivery: &Value) -> String {
    delivery
        .get("customer")
        .and_then(|customer| customer.get("phone"))
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .or_else(|| delivery.get("phone").and_then(Value::as_str))
        .or_else(|| delivery.get("customerPhone").and_then(Value::as_str))
        .unwrap_or("N/A")
        .to_string()
}

fn gps_of(delivery: &Value) -> Option<(f64, f64)> {
    let gps = delivery.get("gpsLocation")?;
    Some((gps.get("lat")?.as_f64()?, gps.get("lng")?.as_f64()?))
}

fn field(snap: &Extra, keys: &[&str]) -> String {
    for source in [snap.profile.as_ref(), snap.user.as_ref()]
        .into_iter()
        .flatten()
    {
        for key in keys {
            if let Some(text) = source
                .get(*key)
                .and_then(Value::as_str)
                .filter(|text| !text.is_empty())
            {
                return text.to_string();
            }
        }
    }
    "N/A".to_string()
}

/// `driverProfile.id || user.id || user._id`. A missing id is not sent as `"undefined"`.
fn account_driver_id(profile: &Option<Value>, user: &Option<Value>) -> Option<String> {
    if let Some(id) = json_text(profile.as_ref().and_then(|value| value.get("id"))) {
        return Some(id);
    }
    let user = user.as_ref()?;
    json_text(user.get("id")).or_else(|| json_text(user.get("_id")))
}

fn json_text(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(text) if !text.is_empty() => Some(text.clone()),
        Value::Number(number) => Some(number.to_string()),
        _ => None,
    }
}

fn text_at(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

fn unread(snap: &Extra) -> usize {
    snap.notes.items.iter().filter(|item| !item.read).count()
}

fn ago(ms: i64) -> String {
    let delta = (domain::unix_ms_now() - ms).max(0) / 1000;
    if delta < 60 {
        "Just now".to_string()
    } else if delta < 3600 {
        format!("{}m ago", delta / 60)
    } else {
        format!("{}h ago", delta / 3600)
    }
}

fn format_meters(meters: f64) -> String {
    if meters >= 1000.0 {
        format!("{:.1} km", meters / 1000.0)
    } else {
        format!("{} m", meters.round() as i64)
    }
}

fn format_eta(seconds: f64) -> String {
    let mins = (seconds / 60.0).ceil().max(1.0) as i64;
    if mins == 1 {
        "1 min".to_string()
    } else {
        format!("{mins} min")
    }
}

fn directions_root(value: Value) -> Value {
    if value.get("polyline").is_some() {
        return value;
    }
    value
        .get("data")
        .filter(|data| data.get("polyline").is_some())
        .cloned()
        .unwrap_or(value)
}

fn to_latlng(fix: crate::platform::location::Fix) -> LatLng {
    LatLng {
        latitude: fix.latitude,
        longitude: fix.longitude,
    }
}

fn spawn(ctx: &Arc<Ctx>, work: fn(&Ctx)) {
    let ctx = Arc::clone(ctx);
    std::thread::spawn(move || work(&ctx));
}

fn post(ctx: &Ctx, update: impl FnOnce(&AppWindow) + Send + 'static) {
    let ui = ctx.ui.clone();
    let _ = slint::invoke_from_event_loop(move || {
        if let Some(ui) = ui.upgrade() {
            update(&ui);
        }
    });
}

fn with_ui<T>(ctx: &Ctx, read: impl FnOnce(&AppWindow) -> T) -> Option<T> {
    ctx.ui.upgrade().map(|ui| read(&ui))
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|err| err.into_inner())
}

fn ss(text: impl AsRef<str>) -> SharedString {
    text.as_ref().into()
}

fn model<T: Clone + 'static>(items: Vec<T>) -> ModelRc<T> {
    ModelRc::new(VecModel::from(items))
}
