use crate::engine::Result;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use reqwest::{blocking::Client, StatusCode, Url};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Write},
    net::{Ipv4Addr, TcpListener, TcpStream},
    sync::{
        atomic::{AtomicU8, Ordering},
        LazyLock,
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const CLIENT_ID: &str = match option_env!("RTM_GOOGLE_CLIENT_ID") {
    Some(value) => value,
    None => "",
};
const CLIENT_SECRET: &str = match option_env!("RTM_GOOGLE_CLIENT_SECRET") {
    Some(value) => value,
    None => "",
};
const SCOPE: &str = "https://www.googleapis.com/auth/drive";
const CANCELLED: &str = "Google sign-in was cancelled.";

pub static HTTP: LazyLock<std::result::Result<Client, reqwest::Error>> = LazyLock::new(|| {
    Client::builder()
        .timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .build()
});

pub struct Login(AtomicU8);

impl Default for Login {
    fn default() -> Self {
        Self(AtomicU8::new(0))
    }
}

impl Login {
    pub fn cancel(&self) {
        let _ = self
            .0
            .compare_exchange(0, 1, Ordering::AcqRel, Ordering::Acquire);
    }

    pub fn check(&self) -> Result<()> {
        if self.0.load(Ordering::Acquire) == 1 {
            Err(CANCELLED.into())
        } else {
            Ok(())
        }
    }

    pub fn commit(&self) -> Result<()> {
        self.0
            .compare_exchange(0, 2, Ordering::AcqRel, Ordering::Acquire)
            .map(|_| ())
            .map_err(|_| CANCELLED.into())
    }
}

pub fn configured() -> bool {
    !CLIENT_ID.is_empty() && !CLIENT_SECRET.is_empty()
}

pub fn owns_client(client_id: &str) -> bool {
    configured() && client_id == CLIENT_ID
}

pub fn revoke(refresh_token: &str) -> Result<()> {
    let client = HTTP
        .as_ref()
        .map_err(|_| "Could not initialize Google Drive.")?;
    let response = client
        .post("https://oauth2.googleapis.com/revoke")
        .form(&[("token", refresh_token)])
        .send()
        .map_err(|_| "Could not reach Google to revoke access. Try again.")?;
    if !response.status().is_success() {
        return Err(
            "Google could not revoke this access. Use Google Account connections to remove it."
                .into(),
        );
    }
    Ok(())
}

pub fn random_key() -> Result<String> {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).map_err(|_| "Could not initialize secure Google sign-in.")?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

pub fn remote_id(permission_id: &str) -> String {
    let digest = Sha256::digest(permission_id.as_bytes());
    format!("gdrive-{}", URL_SAFE_NO_PAD.encode(&digest[..24]))
}

#[derive(Deserialize)]
struct Exchange {
    access_token: String,
    refresh_token: Option<String>,
    expires_in: u64,
    #[serde(default)]
    scope: String,
}

#[derive(Deserialize, Serialize)]
pub struct Token {
    pub access_token: String,
    pub refresh_token: String,
    token_type: String,
    expiry: String,
}

pub fn credentials(token: &Token) -> Result<serde_json::Value> {
    Ok(serde_json::json!({
        "scope": "drive",
        "client_id": CLIENT_ID,
        "client_secret": CLIENT_SECRET,
        "token": serde_json::to_string(token).map_err(|_| "Could not store Google sign-in.")?,
    }))
}

fn callback_uri(port: u16) -> String {
    format!("http://127.0.0.1:{port}/oauth/callback")
}

fn callback(request: &str, port: u16, state: &str) -> Option<Result<String>> {
    let mut line = request.lines().next()?.split_ascii_whitespace();
    if line.next()? != "GET" {
        return None;
    }
    let target = line.next()?;
    if !target.starts_with("/oauth/callback?") {
        return None;
    }
    let expected = format!("127.0.0.1:{port}");
    let hosts: Vec<_> = request
        .lines()
        .skip(1)
        .filter_map(|line| {
            let (key, value) = line.split_once(':')?;
            key.eq_ignore_ascii_case("host").then(|| value.trim())
        })
        .collect();
    if hosts.as_slice() != [expected.as_str()] {
        return None;
    }
    let url = Url::parse(&format!("http://{expected}{target}")).ok()?;
    let matches = |key: &str| {
        url.query_pairs()
            .filter(|(name, _)| name == key)
            .map(|(_, value)| value.into_owned())
            .collect::<Vec<_>>()
    };
    if matches("state").as_slice() != [state] {
        return None;
    }
    if let [error] = matches("error").as_slice() {
        return Some(Err(if error == "access_denied" {
            CANCELLED
        } else {
            "Google could not authorize this connection."
        }
        .into()));
    }
    if let [code] = matches("code").as_slice() {
        if !code.is_empty() && !code.chars().any(char::is_control) {
            return Some(Ok(code.clone()));
        }
    }
    None
}

fn read_callback(stream: &mut TcpStream, login: &Login) -> Option<String> {
    stream
        .set_read_timeout(Some(Duration::from_millis(200)))
        .ok()?;
    let started = Instant::now();
    let mut data = Vec::new();
    let mut chunk = [0; 1024];
    while started.elapsed() < Duration::from_secs(2) && login.check().is_ok() {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => data.extend_from_slice(&chunk[..n]),
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
                ) =>
            {
                continue
            }
            Err(_) => break,
        }
        if data.len() > 16 * 1024 {
            break;
        }
        if let Some(end) = data.windows(4).position(|part| part == b"\r\n\r\n") {
            return String::from_utf8(data[..end].to_vec()).ok();
        }
    }
    None
}

fn wait_for_code(
    listener: TcpListener,
    port: u16,
    state: &str,
    login: &Login,
    id: bool,
) -> Result<String> {
    let started = Instant::now();
    while started.elapsed() < Duration::from_secs(180) {
        login.check()?;
        let mut stream = match listener.accept() {
            Ok((stream, _)) => stream,
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(60));
                continue;
            }
            Err(_) => return Err("The local Google sign-in callback stopped.".into()),
        };
        let result =
            read_callback(&mut stream, login).and_then(|data| callback(&data, port, state));
        let (status, message) = if result.is_some() {
            (
                "200 OK",
                if id {
                    "Tutup tab ini dan kembali ke AlirDrive."
                } else {
                    "Close this tab and return to AlirDrive."
                },
            )
        } else {
            (
                "400 Bad Request",
                if id {
                    "Permintaan masuk tidak valid."
                } else {
                    "Invalid sign-in request."
                },
            )
        };
        let body = format!("<!doctype html><html lang=\"{}\"><meta charset=\"utf-8\"><title>AlirDrive</title><p>{message}</p></html>", if id { "id" } else { "en" });
        let _ = stream.set_write_timeout(Some(Duration::from_millis(250)));
        let _ = write!(stream, "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: default-src 'none'\r\n\r\n{body}", body.len());
        if let Some(result) = result {
            return result;
        }
    }
    Err("Google sign-in timed out. Try again.".into())
}

pub fn authorize(login: &Login, id: bool) -> Result<Token> {
    if !configured() {
        return Err("Google Drive sign-in is unavailable in this build. Install an official configured build.".into());
    }
    let client = HTTP
        .as_ref()
        .map_err(|_| "Could not initialize Google sign-in.")?;
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .map_err(|_| "Could not open the local Google sign-in callback.")?;
    listener
        .set_nonblocking(true)
        .map_err(|_| "Could not open the local Google sign-in callback.")?;
    let port = listener
        .local_addr()
        .map_err(|_| "Could not find the local Google sign-in callback.")?
        .port();
    let redirect = callback_uri(port);
    let state = random_key()?;
    let verifier = random_key()?;
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let mut url =
        Url::parse("https://accounts.google.com/o/oauth2/v2/auth").expect("fixed Google URL");
    url.query_pairs_mut().extend_pairs([
        ("client_id", CLIENT_ID),
        ("redirect_uri", &redirect),
        ("response_type", "code"),
        ("scope", SCOPE),
        ("state", &state),
        ("code_challenge", &challenge),
        ("code_challenge_method", "S256"),
        ("access_type", "offline"),
        ("prompt", "select_account consent"),
        ("hl", if id { "id" } else { "en" }),
    ]);
    login.check()?;
    open_browser(url.as_str())?;
    let code = wait_for_code(listener, port, &state, login, id)?;
    login.check()?;
    let response = client
        .post("https://oauth2.googleapis.com/token")
        .form(&[
            ("client_id", CLIENT_ID),
            ("client_secret", CLIENT_SECRET),
            ("code", &code),
            ("code_verifier", &verifier),
            ("redirect_uri", &redirect),
            ("grant_type", "authorization_code"),
        ])
        .send()
        .map_err(|_| "Could not contact Google to complete sign-in.")?;
    let exchange: Exchange = if response.status().is_success() {
        response
            .json()
            .map_err(|_| "Google returned an incomplete sign-in response.")?
    } else {
        return Err(if response.status() == StatusCode::TOO_MANY_REQUESTS {
            "Google is limiting requests. Try again later."
        } else {
            "Google could not complete sign-in. Try again."
        }
        .into());
    };
    login.check()?;
    if !exchange
        .scope
        .split_ascii_whitespace()
        .any(|scope| scope == SCOPE)
    {
        return Err("Allow access to Google Drive to connect this account.".into());
    }
    let refresh_token = exchange
        .refresh_token
        .filter(|token| !token.is_empty())
        .ok_or("Google did not grant offline access. Retry sign-in.")?;
    if exchange.access_token.is_empty() || exchange.expires_in == 0 {
        return Err("Google returned an incomplete sign-in response.".into());
    }
    let expires = SystemTime::now() + Duration::from_secs(exchange.expires_in.min(86_400));
    Ok(Token {
        access_token: exchange.access_token,
        refresh_token,
        token_type: "Bearer".into(),
        expiry: rfc3339(expires)?,
    })
}

fn rfc3339(time: SystemTime) -> Result<String> {
    time::OffsetDateTime::from_unix_timestamp(
        time.duration_since(UNIX_EPOCH)
            .map_err(|_| "System time is invalid.")?
            .as_secs() as i64,
    )
    .map_err(|_| "System time is invalid.")?
    .format(&time::format_description::well_known::Rfc3339)
    .map_err(|_| "System time is invalid.".into())
}

pub fn open_browser(url: &str) -> Result<()> {
    #[cfg(windows)]
    {
        use std::ptr::null;
        use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};
        let url: Vec<u16> = url.encode_utf16().chain(Some(0)).collect();
        // ShellExecute delegates the fixed HTTPS URL to the user's default browser.
        let result = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                null(),
                url.as_ptr(),
                null(),
                null(),
                SW_SHOWNORMAL,
            )
        };
        if result as isize > 32 {
            Ok(())
        } else {
            Err("Could not open your default browser.".into())
        }
    }
    #[cfg(not(windows))]
    {
        #[cfg(target_os = "macos")]
        let opener = "open";
        #[cfg(all(not(windows), not(target_os = "macos")))]
        let opener = "xdg-open";
        let mut child = crate::engine::hidden_command(opener)
            .arg(url)
            .spawn()
            .map_err(|_| "Could not open your default browser.")?;
        thread::spawn(move || {
            let _ = child.wait();
        });
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn callback_accepts_one_code_for_the_correct_state_and_host() {
        let request = |query: &str, host: &str| {
            format!("GET /oauth/callback?{query} HTTP/1.1\r\nHost: {host}")
        };
        assert_eq!(
            callback(
                &request("code=a%2Fb&state=key", "127.0.0.1:5555"),
                5555,
                "key"
            ),
            Some(Ok("a/b".into()))
        );
        for query in [
            "code=a&state=wrong",
            "code=a&state=key&state=key",
            "code=a&code=b&state=key",
        ] {
            assert!(callback(&request(query, "127.0.0.1:5555"), 5555, "key").is_none());
        }
        assert!(callback(&request("code=a&state=key", "localhost:5555"), 5555, "key").is_none());
        assert_eq!(
            callback(
                &request("error=access_denied&state=key", "127.0.0.1:5555"),
                5555,
                "key"
            ),
            Some(Err(CANCELLED.into()))
        );
    }

    #[test]
    fn cancellation_prevents_commit_and_remote_ids_are_stable() {
        let login = Login::default();
        login.cancel();
        assert!(login.commit().is_err());
        assert_eq!(remote_id("account-one"), remote_id("account-one"));
        assert_ne!(remote_id("account-one"), remote_id("account-two"));
        assert!(crate::engine::remote_name(&remote_id("account-one")).is_ok());
    }
}
