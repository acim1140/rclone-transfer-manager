use std::{collections::HashMap,io::{BufRead,BufReader},process::{Command,Child,Stdio},sync::{Arc,Mutex},thread,time::Duration};
use serde::Serialize;
use tauri::{AppHandle,Emitter,Manager,State};
struct Transfers { active:Mutex<HashMap<u64,Arc<Mutex<Child>>>>,next:Mutex<u64> }
#[derive(Clone,Serialize)] struct Progress { id:u64,line:String }
#[derive(Clone,Serialize)] struct Finished { id:u64,success:bool }
fn hidden_command(p:impl AsRef<std::ffi::OsStr>)->Command { let mut c=Command::new(p); #[cfg(target_os="windows")] { use std::os::windows::process::CommandExt; c.creation_flags(0x08000000); } c }
fn rclone_command()->Command {
 if let Some(local)=std::env::var_os("LOCALAPPDATA"){
 let base=std::path::PathBuf::from(local).join("Microsoft").join("WinGet");
 let link=base.join("Links").join("rclone.exe");
 if link.is_file(){return hidden_command(link)}
 if let Ok(entries)=std::fs::read_dir(base.join("Packages")){for e in entries.flatten(){if e.file_name().to_string_lossy().starts_with("Rclone.Rclone_"){let p=e.path().join("rclone.exe");if p.is_file(){return hidden_command(p)}if let Ok(sub)=std::fs::read_dir(e.path()){for d in sub.flatten(){let p=d.path().join("rclone.exe");if p.is_file(){return hidden_command(p)}}}}}}
 }
 hidden_command("rclone.exe")
}
fn run_cmd(args:&[&str])->Result<String,String>{let out=rclone_command().args(args).output().map_err(|e|format!("Cannot start rclone: {e}"))?;if !out.status.success(){return Err(String::from_utf8_lossy(&out.stderr).to_string())}Ok(String::from_utf8_lossy(&out.stdout).to_string())}
fn checked_remote(r:&str)->Result<(),String>{if r.is_empty()||!r.chars().all(|c|c.is_ascii_alphanumeric()||c=='_'||c=='-'||c==' '){return Err("Invalid remote name".into())}Ok(())}
#[tauri::command] async fn version()->Result<String,String>{run_cmd(&["version"]).map(|x|x.lines().next().unwrap_or("").to_string())}
#[tauri::command] async fn remotes()->Result<Vec<String>,String>{run_cmd(&["listremotes"]).map(|x|x.lines().map(|s|s.trim_end_matches(':').to_string()).filter(|s|!s.is_empty()).collect())}
#[tauri::command] async fn browse(remote:String,path:String)->Result<serde_json::Value,String>{checked_remote(&remote)?;let s=run_cmd(&["lsjson","--max-depth","1",&format!("{remote}:{path}")])?;serde_json::from_str(&s).map_err(|e|e.to_string())}
#[tauri::command] async fn quota(remote:String)->Result<serde_json::Value,String>{checked_remote(&remote)?;let s=run_cmd(&["about",&format!("{remote}:"),"--json"])?;serde_json::from_str(&s).map_err(|e|e.to_string())}
#[tauri::command] fn transfer(app:AppHandle,state:State<'_,Transfers>,source:String,destination:String,chunk:String,parallel:u8)->Result<u64,String>{
if source.trim().is_empty()||destination.trim().is_empty(){return Err("Source and destination are required".into())}
if !["16M","32M","64M","128M","256M"].contains(&chunk.as_str()) || !(1..=16).contains(&parallel){return Err("Invalid transfer settings".into())}
let id={let mut n=state.next.lock().map_err(|e|e.to_string())?;*n+=1;*n};
let mut child=rclone_command().args(["copy",&source,&destination,"--stats","1s","--stats-one-line","--stats-log-level","NOTICE","--log-level","NOTICE","--drive-chunk-size",&chunk,"--transfers",&parallel.to_string(),"--checkers","8","--retries","5"]).stdout(Stdio::piped()).stderr(Stdio::piped()).stdin(Stdio::null()).spawn().map_err(|e|e.to_string())?;
let stderr=child.stderr.take().ok_or("Cannot capture process log")?;let stdout=child.stdout.take().ok_or("Cannot capture process output")?;
let child=Arc::new(Mutex::new(child));state.active.lock().map_err(|e|e.to_string())?.insert(id,child.clone());
for reader in [Box::new(BufReader::new(stderr)) as Box<dyn BufRead+Send>,Box::new(BufReader::new(stdout)) as Box<dyn BufRead+Send>]{
let a=app.clone();thread::spawn(move||{for line in reader.lines(){if let Ok(line)=line{let _=a.emit("progress",Progress{id,line});}}});
}
thread::spawn(move||{let success=loop{let status=child.lock().ok().and_then(|mut c|c.try_wait().ok()).flatten();if let Some(s)=status{break s.success()}thread::sleep(Duration::from_millis(250))};let _=app.emit("finished",Finished{id,success});let st=app.state::<Transfers>();if let Ok(mut a)=st.active.lock(){a.remove(&id);};});
Ok(id)
}
#[tauri::command] fn cancel(state:State<'_,Transfers>,id:u64)->Result<(),String>{let c=state.active.lock().map_err(|e|e.to_string())?.get(&id).cloned().ok_or("Transfer not running")?;let mut child=c.lock().map_err(|e|e.to_string())?;child.kill().map_err(|e|e.to_string())}
#[tauri::command] async fn picker(folder:bool)->Result<Vec<String>,String>{
#[cfg(target_os="windows")] {
let code=if folder{r#"Add-Type -AssemblyName System.Windows.Forms; $d=New-Object System.Windows.Forms.FolderBrowserDialog; if($d.ShowDialog() -eq 'OK'){$d.SelectedPath | ConvertTo-Json -Compress}"#}else{r#"Add-Type -AssemblyName System.Windows.Forms; $d=New-Object System.Windows.Forms.OpenFileDialog; $d.Multiselect=$true; if($d.ShowDialog() -eq 'OK'){$d.FileNames | ConvertTo-Json -Compress}"#};
let out=hidden_command("powershell.exe").args(["-NoProfile","-STA","-Command",code]).output().map_err(|e|e.to_string())?;let s=String::from_utf8_lossy(&out.stdout).trim().to_string();if s.is_empty(){return Ok(vec![])}
let v:serde_json::Value=serde_json::from_str(&s).map_err(|e|e.to_string())?;
return Ok(match v{serde_json::Value::String(s)=>vec![s],serde_json::Value::Array(arr)=>arr.into_iter().filter_map(|x|x.as_str().map(str::to_string)).collect(),_=>vec![]})
}
#[cfg(not(target_os="windows"))] {let _=folder;Err("Windows only".into())}
}
fn authenticate(name:&str)->Result<(),String>{
 let mut c=rclone_command();
 c.args(["config","reconnect",&format!("{name}:" )]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
 let mut child=c.spawn().map_err(|e|e.to_string())?;
 if let Some(mut input)=child.stdin.take(){use std::io::Write; input.write_all(b"y\ny\nn\n").map_err(|e|e.to_string())?;}
 let out=child.wait_with_output().map_err(|e|e.to_string())?;
 if !out.status.success(){return Err("Google sign-in did not complete. Check browser authorization and try again.".into())}
 run_cmd(&["about",&format!("{name}:"),"--json"])?;
 Ok(())
}
#[tauri::command] async fn add_account(name:String,template:String)->Result<(),String>{
 checked_remote(&name)?;checked_remote(&template)?;
 tauri::async_runtime::spawn_blocking(move||{
 let existing=run_cmd(&["listremotes"])?;
 if existing.lines().any(|s|s==format!("{name}:")){return Err("Account name already exists".into())}
 let raw=run_cmd(&["config","dump"])?;
 let config:serde_json::Value=serde_json::from_str(&raw).map_err(|_|"Cannot read local OAuth configuration")?;
 let src=config.get(&template).ok_or("Choose an existing Google Drive account")?;
 if src["type"].as_str()!=Some("drive"){return Err("Choose a Google Drive account".into())}
 let id=src["client_id"].as_str().unwrap_or("");
 let secret=src["client_secret"].as_str().unwrap_or("");
 if id.is_empty()||secret.is_empty(){return Err("Existing account has no custom OAuth credentials".into())}
 // Create a separate remote without copying its access token.
 let result=run_cmd(&["config","create",&name,"drive","client_id",id,"client_secret",secret,"scope","drive","--non-interactive","--no-obscure"]);
 if result.is_err(){return Err("Could not create account configuration".into())}
 if let Err(e)=authenticate(&name){let _=run_cmd(&["config","delete",&name]);return Err(e)}
 Ok(())
 }).await.map_err(|e|e.to_string())?
}
#[tauri::command] async fn reconnect_account(name:String)->Result<(),String>{
 checked_remote(&name)?;
 tauri::async_runtime::spawn_blocking(move||authenticate(&name)).await.map_err(|e|e.to_string())?
}
#[tauri::command] async fn trash_items(remote:String,paths:Vec<String>)->Result<(),String>{
 checked_remote(&remote)?;
 if paths.is_empty() || paths.iter().any(|p|p.trim().is_empty()||p.starts_with('/')||p.split('/').any(|x|x==".."||x=="."||x.is_empty())){return Err("Invalid file selection".into())}
 tauri::async_runtime::spawn_blocking(move||{
 let raw=run_cmd(&["config","dump"])?;
 let config:serde_json::Value=serde_json::from_str(&raw).map_err(|_|"Cannot read configuration")?;
 if config.get(&remote).and_then(|x|x["type"].as_str())!=Some("drive"){return Err("Trash is supported only for Google Drive".into())}
 for p in paths {let target=format!("{remote}:{p}");let stat=run_cmd(&["lsjson","--stat",&target])?;let item:serde_json::Value=serde_json::from_str(&stat).map_err(|_|"Cannot identify selected item")?;
 let command=if item["IsDir"].as_bool()==Some(true){"purge"}else{"deletefile"};
 run_cmd(&[command,&target,"--drive-use-trash=true"])?;
 } Ok(())
 }).await.map_err(|e|e.to_string())?
}
#[tauri::command] fn open_project()->Result<(),String>{
 #[cfg(target_os="windows")] {hidden_command("explorer.exe").arg("https://github.com/acim1140/rclone-transfer-manager").spawn().map_err(|e|e.to_string())?;Ok(())}
 #[cfg(not(target_os="windows"))] {Err("Windows only".into())}
}
#[tauri::command] async fn account_info(remote:String)->Result<serde_json::Value,String>{
 checked_remote(&remote)?;
 tauri::async_runtime::spawn_blocking(move||{
 let raw=run_cmd(&["config","userinfo",&format!("{remote}:"),"--json"])?;
 let v:serde_json::Value=serde_json::from_str(&raw).map_err(|_|"Account identity unavailable")?;
 let get=|keys:&[&str]| keys.iter().find_map(|k|v.get(*k).or_else(||v.get("user").and_then(|u|u.get(*k))).and_then(|x|x.as_str())).unwrap_or("").to_string();
 Ok(serde_json::json!({"email":get(&["email","emailAddress","Email","EmailAddress","email_address"]),"name":get(&["name","displayName","Name","DisplayName","display_name"])}))
 }).await.map_err(|e|e.to_string())?
}
#[tauri::command] async fn new_folder(remote:String,path:String,name:String)->Result<(),String>{
 checked_remote(&remote)?;
 if name.trim().is_empty()||name.contains('/')||name.contains('\\')||name=="."||name==".." {return Err("Invalid folder name".into())}
 let target=format!("{remote}:{}",if path.is_empty(){name}else{format!("{path}/{name}")});
 tauri::async_runtime::spawn_blocking(move||run_cmd(&["mkdir",&target]).map(|_|())).await.map_err(|e|e.to_string())?
}
#[tauri::command] fn focus_app(app:AppHandle)->Result<(),String>{
 if let Some(w)=app.get_webview_window("main"){let _=w.unminimize();let _=w.show();w.set_focus().map_err(|e|e.to_string())?;} Ok(())
}
pub fn run(){tauri::Builder::default().manage(Transfers{active:Mutex::new(HashMap::new()),next:Mutex::new(0)}).invoke_handler(tauri::generate_handler![version,remotes,browse,quota,transfer,cancel,picker,add_account,reconnect_account,trash_items,open_project,account_info,new_folder,focus_app]).run(tauri::generate_context!()).expect("Tauri application failed");}
