use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, State};

/// Keep the most recent user navigation until the authenticated workspace listens.
#[derive(Default)]
pub struct PendingNavigation(Mutex<Option<String>>);

impl PendingNavigation {
    pub fn remember(&self, route: &str) -> Result<(), String> {
        if !crate::tray::valid_route(route) {
            return Err("Invalid desktop route".into());
        }
        *self.0.lock().map_err(|e| e.to_string())? = Some(route.into());
        Ok(())
    }

    fn take(&self) -> Result<Option<String>, String> {
        Ok(self.0.lock().map_err(|e| e.to_string())?.take())
    }
}

pub fn navigate(app: &AppHandle, event: &str, route: &str) {
    if app.state::<PendingNavigation>().remember(route).is_err() {
        return;
    }
    crate::tray::show_main(app);
    let _ = app.emit_to("main", event, route);
}

#[tauri::command]
pub fn app_take_pending_route(
    pending: State<'_, PendingNavigation>,
) -> Result<Option<String>, String> {
    pending.take()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_navigation_survives_until_consumed_once() {
        let pending = PendingNavigation::default();
        pending.remember("/channel/startup").unwrap();
        assert_eq!(pending.take().unwrap().as_deref(), Some("/channel/startup"));
        assert_eq!(pending.take().unwrap(), None);
    }

    #[test]
    fn latest_intent_wins_and_invalid_routes_do_not_replace_it() {
        let pending = PendingNavigation::default();
        pending.remember("/channel/one").unwrap();
        pending.remember("/channel/two?message=thread").unwrap();
        assert!(pending.remember("https://external.test").is_err());
        assert_eq!(
            pending.take().unwrap().as_deref(),
            Some("/channel/two?message=thread")
        );
    }
}
