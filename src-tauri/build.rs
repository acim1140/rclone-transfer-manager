fn main() {
    const ID: &str = "RTM_GOOGLE_CLIENT_ID";
    const SECRET: &str = "RTM_GOOGLE_CLIENT_SECRET";
    for key in [ID, SECRET, "RTM_REQUIRE_GOOGLE_OAUTH"] {
        println!("cargo:rerun-if-env-changed={key}");
    }
    let id = std::env::var(ID).unwrap_or_default();
    let secret = std::env::var(SECRET).unwrap_or_default();
    if !id.is_empty() || !secret.is_empty() {
        let valid = |value: &str| {
            !value.is_empty()
                && value.len() < 512
                && value
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
        };
        assert!(
            valid(id.strip_suffix(".apps.googleusercontent.com").unwrap_or_default()) && valid(&secret),
            "Configure both RTM_GOOGLE_CLIENT_ID and RTM_GOOGLE_CLIENT_SECRET using a Google Desktop client."
        );
    } else {
        assert!(
            std::env::var("RTM_REQUIRE_GOOGLE_OAUTH").as_deref() != Ok("1"),
            "An official build requires the application's Google OAuth Desktop client."
        );
    }
    tauri_build::build()
}
