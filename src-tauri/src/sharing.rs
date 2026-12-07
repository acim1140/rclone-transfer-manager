use crate::{
    drive_api::{self, DriveItem},
    AppState, Result,
};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::sync::Arc;
use tauri::State;

const PERMISSION_FIELDS: &str =
    "nextPageToken,permissions(id,type,role,emailAddress,domain,displayName,allowFileDiscovery,permissionDetails(inherited))";

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Viewer,
    Commenter,
    Editor,
}

impl Role {
    fn google(self) -> &'static str {
        match self {
            Self::Viewer => "reader",
            Self::Commenter => "commenter",
            Self::Editor => "writer",
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub enum Change {
    Invite {
        email: String,
        role: Role,
        notify: bool,
    },
    Public {
        role: Role,
        confirmed: bool,
    },
    Restricted,
    Edit {
        permission: String,
        role: Role,
    },
    Revoke {
        permission: String,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PermissionDetail {
    inherited: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GooglePermission {
    id: String,
    #[serde(rename = "type")]
    kind: String,
    role: String,
    email_address: Option<String>,
    domain: Option<String>,
    display_name: Option<String>,
    allow_file_discovery: Option<bool>,
    #[serde(default)]
    permission_details: Vec<PermissionDetail>,
}

impl GooglePermission {
    fn inherited_only(&self) -> bool {
        !self.permission_details.is_empty()
            && self
                .permission_details
                .iter()
                .all(|detail| detail.inherited)
    }

    fn editable(&self) -> bool {
        matches!(self.role.as_str(), "reader" | "commenter" | "writer")
            && matches!(self.kind.as_str(), "user" | "group" | "domain" | "anyone")
            && !self.inherited_only()
    }

    fn view(self, can_share: bool) -> Permission {
        let editable = can_share && self.editable();
        let inherited = self.inherited_only();
        Permission {
            id: self.id,
            kind: self.kind,
            role: self.role,
            email: self.email_address,
            domain: self.domain,
            name: self.display_name,
            discoverable: self.allow_file_discovery.unwrap_or(false),
            inherited,
            editable,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Permission {
    id: String,
    kind: String,
    role: String,
    email: Option<String>,
    domain: Option<String>,
    name: Option<String>,
    discoverable: bool,
    inherited: bool,
    editable: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Sharing {
    name: String,
    link: String,
    can_share: bool,
    permissions: Vec<Permission>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PermissionPage {
    #[serde(default)]
    permissions: Vec<GooglePermission>,
    next_page_token: Option<String>,
}

async fn permissions(model: &Arc<AppState>, item: &DriveItem) -> Result<Vec<GooglePermission>> {
    let mut permissions = Vec::new();
    let mut page_token = None;
    for _ in 0..20 {
        let mut query = vec![("fields", PERMISSION_FIELDS), ("pageSize", "100")];
        if let Some(token) = page_token.as_deref() {
            query.push(("pageToken", token));
        }
        let page: PermissionPage = drive_api::decode(
            drive_api::request(
                model,
                item,
                Method::GET,
                item.url(&["permissions"]),
                &query,
                None,
            )
            .await?,
        )
        .await?;
        permissions.extend(page.permissions);
        page_token = page.next_page_token;
        if page_token.is_none() {
            return Ok(permissions);
        }
    }
    Err("This item has too many permissions to manage here. Open it in Google Drive.".into())
}

async fn details(model: &Arc<AppState>, item: &DriveItem) -> Result<Sharing> {
    let metadata = drive_api::metadata(
        model,
        item,
        "name,mimeType,webViewLink,capabilities(canShare)",
    )
    .await?;
    let can_share = metadata.capabilities.can_share;
    let permissions = permissions(model, item)
        .await?
        .into_iter()
        .map(|permission| permission.view(can_share))
        .collect();
    Ok(Sharing {
        name: metadata.name,
        link: drive_api::drive_link(item, metadata.web_view_link.as_deref()),
        can_share,
        permissions,
    })
}

#[tauri::command]
pub async fn share_details(state: State<'_, Arc<AppState>>, item: DriveItem) -> Result<Sharing> {
    details(&state, &item).await
}

fn valid_email(email: &str) -> bool {
    let Some((local, domain)) = email.split_once('@') else {
        return false;
    };
    email.len() <= 254
        && !local.is_empty()
        && domain.contains('.')
        && !domain.contains('@')
        && !email.chars().any(|c| c.is_whitespace() || c.is_control())
}

#[tauri::command]
pub async fn share_change(
    state: State<'_, Arc<AppState>>,
    item: DriveItem,
    change: Change,
) -> Result<Sharing> {
    // Google rejects overlapping ACL updates. This mutex is independent of the transfer queue.
    let _update = state
        .sharing
        .try_lock()
        .map_err(|_| "A sharing update is already in progress.")?;
    item.validate()?;
    let metadata =
        drive_api::metadata(&state, &item, "name,mimeType,capabilities(canShare)").await?;
    if !metadata.capabilities.can_share {
        return Err("You do not have permission to manage sharing for this item.".into());
    }
    let model = state.inner();
    let collection = || item.url(&["permissions"]);
    let direct = |id: &str| item.url(&["permissions", id]);
    match change {
        Change::Invite {
            email,
            role,
            notify,
        } => {
            let email = email.trim();
            if !valid_email(email) {
                return Err("Enter a valid email address.".into());
            }
            drive_api::request(
                model,
                &item,
                Method::POST,
                collection(),
                &[(
                    "sendNotificationEmail",
                    if notify { "true" } else { "false" },
                )],
                Some(&json!({ "type": "user", "role": role.google(), "emailAddress": email })),
            )
            .await?;
        }
        Change::Public { role, confirmed } => {
            if !confirmed {
                return Err("Confirm the change to public link access first.".into());
            }
            let entries = permissions(model, &item).await?;
            if let Some(existing) = entries.iter().find(|p| p.kind == "anyone" && p.editable()) {
                drive_api::valid_id(&existing.id)?;
                drive_api::request(
                    model,
                    &item,
                    Method::PATCH,
                    direct(&existing.id),
                    &[],
                    Some(&json!({ "role": role.google(), "allowFileDiscovery": false })),
                )
                .await?;
            } else if entries.iter().any(|p| p.kind == "anyone") {
                return Err(
                    "Public access is inherited. Manage it on the parent in Google Drive.".into(),
                );
            } else {
                drive_api::request(model, &item, Method::POST, collection(), &[],
                    Some(&json!({ "type": "anyone", "role": role.google(), "allowFileDiscovery": false }))).await?;
            }
        }
        Change::Restricted => {
            let entries = permissions(model, &item).await?;
            if entries.iter().any(|p| p.kind == "anyone" && !p.editable()) {
                return Err(
                    "Public access is inherited. Manage it on the parent in Google Drive.".into(),
                );
            }
            for permission in entries.iter().filter(|p| p.kind == "anyone") {
                drive_api::valid_id(&permission.id)?;
                drive_api::request(
                    model,
                    &item,
                    Method::DELETE,
                    direct(&permission.id),
                    &[],
                    None,
                )
                .await?;
            }
        }
        change @ (Change::Edit { .. } | Change::Revoke { .. }) => {
            let (id, role) = match change {
                Change::Edit { permission, role } => (permission, Some(role)),
                Change::Revoke { permission } => (permission, None),
                _ => unreachable!(),
            };
            drive_api::valid_id(&id)?;
            let entry: GooglePermission = drive_api::decode(
                drive_api::request(
                    model,
                    &item,
                    Method::GET,
                    direct(&id),
                    &[("fields", "id,type,role,permissionDetails(inherited)")],
                    None,
                )
                .await?,
            )
            .await?;
            if !entry.editable() || entry.kind == "anyone" {
                return Err("This permission cannot be changed here.".into());
            }
            if let Some(role) = role {
                drive_api::request(
                    model,
                    &item,
                    Method::PATCH,
                    direct(&id),
                    &[],
                    Some(&json!({ "role": role.google() })),
                )
                .await?;
            } else {
                drive_api::request(model, &item, Method::DELETE, direct(&id), &[], None).await?;
            }
        }
    }
    model.media.invalidate_item(&item.id);
    details(model, &item).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inherited_and_ownership_permissions_cannot_be_changed() {
        for (kind, role, inherited, editable) in [
            ("user", "reader", false, true),
            ("user", "writer", true, false),
            ("user", "owner", false, false),
            ("group", "organizer", false, false),
        ] {
            let permission: GooglePermission = serde_json::from_value(json!({
                "id": "abc", "type": kind, "role": role, "permissionDetails": [{ "inherited": inherited }]
            })).unwrap();
            assert_eq!(permission.editable(), editable);
        }
        assert!(!valid_email("name@example.com\nBCC:x"));
        assert!(valid_email("name+qa@example.com"));
    }
}
