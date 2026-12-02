use crate::paths::reject_links;
use crate::windows_identity::{current_user_sid, process_token, token_user_sid, LocalAllocation};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions, TryLockError},
    io,
    mem::size_of,
    os::windows::{
        ffi::OsStrExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::Path,
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::windows::named_pipe::{ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions},
    time::{sleep, timeout},
};
use uuid::Uuid;
use windows_sys::Win32::{
    Foundation::{ERROR_NO_DATA, ERROR_PIPE_BUSY, ERROR_PIPE_NOT_CONNECTED},
    Security::{
        Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW, SECURITY_ATTRIBUTES,
    },
    Storage::FileSystem::SECURITY_IDENTIFICATION,
    System::{
        Pipes::GetNamedPipeServerProcessId,
        Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
    },
};

// 第二次启动允许首窗完成 WebView2 冷启动。回执保留时间覆盖整个请求重试窗口。
const STARTUP_TIMEOUT: Duration = Duration::from_secs(45);
const IO_TIMEOUT: Duration = Duration::from_secs(3);
const RETRY_DELAY: Duration = Duration::from_millis(100);
const PROTOCOL: &[u8; 4] = b"SQW1";
const OPENED: u8 = 1;
const CLOSING: u8 = 2;
const FAILED: u8 = 3;
const INCOMPATIBLE: u8 = 4;

// 管道服务和选主锁的生命周期均为宿主进程；writer.lock 仍由 Store 持有。
pub struct Host {
    _election: File,
    listener: Listener,
}

struct Listener {
    pipe: NamedPipeServer,
    name: String,
    sid: String,
}

fn endpoint(root: &Path, sid: &str) -> String {
    let mut digest = Sha256::new();
    digest.update(sid.as_bytes());
    for unit in root.as_os_str().encode_wide() {
        digest.update(unit.to_le_bytes());
    }
    format!(r"\\.\pipe\ShirohaQuiz-window-{:x}", digest.finalize())
}

fn serve_pipe(name: &str, sid: &str, first: bool) -> io::Result<NamedPipeServer> {
    let descriptor: Vec<_> = format!("D:P(A;;GA;;;{sid})\0").encode_utf16().collect();
    let mut raw = std::ptr::null_mut();
    // SAFETY: SID 来自进程令牌，字符串以 NUL 结尾，描述符通过 LocalFree 释放。
    if unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            descriptor.as_ptr(),
            1,
            &mut raw,
            std::ptr::null_mut(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let _descriptor = LocalAllocation(raw);
    let mut attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: raw,
        bInheritHandle: 0,
    };
    // SAFETY: 属性和描述符在 CreateNamedPipeW 返回前有效；系统复制 ACL。
    unsafe {
        ServerOptions::new()
            .first_pipe_instance(first)
            .reject_remote_clients(true)
            .create_with_security_attributes_raw(
                name,
                (&mut attributes as *mut SECURITY_ATTRIBUTES).cast(),
            )
    }
}

fn verify_server(pipe: &NamedPipeClient, sid: &str) -> io::Result<()> {
    let mut pid = 0;
    // SAFETY: 查询已连接的管道，PID 输出指针在调用期间有效。
    if unsafe { GetNamedPipeServerProcessId(pipe.as_raw_handle(), &mut pid) } == 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: 仅请求查询宿主身份，不继承或改变其权利。
    let raw = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if raw.is_null() {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: OpenProcess 成功转移唯一的句柄所有权。
    let process = unsafe { OwnedHandle::from_raw_handle(raw) };
    let identity = process_token(process.as_raw_handle()).and_then(|token| token_user_sid(&token));
    if identity.as_deref().ok() != Some(sid) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "无法确认现有宿主属于当前用户。",
        ));
    }
    Ok(())
}

async fn forward(name: &str, sid: &str, request: Uuid) -> io::Result<u8> {
    let mut pipe = ClientOptions::new()
        .security_qos_flags(SECURITY_IDENTIFICATION)
        .open(name)?;
    verify_server(&pipe, sid)?;
    pipe.write_all(PROTOCOL).await?;
    pipe.write_all(request.as_bytes()).await?;
    let result = pipe.read_u8().await?;
    // 确认客户端已读回执后，宿主才可断开并复用这条管道。
    pipe.write_u8(result).await?;
    Ok(result)
}

fn retryable(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::NotFound | io::ErrorKind::BrokenPipe | io::ErrorKind::UnexpectedEof
    ) || matches!(error.raw_os_error(), Some(code) if code == ERROR_PIPE_BUSY as i32
            || code == ERROR_PIPE_NOT_CONNECTED as i32 || code == ERROR_NO_DATA as i32)
}

impl Listener {
    async fn bind(name: String, sid: String, deadline: Instant) -> io::Result<Self> {
        loop {
            match serve_pipe(&name, &sid, true) {
                Ok(pipe) => return Ok(Self { pipe, name, sid }),
                // 系统可能暂时保留刚退出的旧宿主的异步管道句柄；始终持有选主锁且坚持首实例检查。
                Err(error)
                    if error.kind() == io::ErrorKind::PermissionDenied
                        && Instant::now() < deadline =>
                {
                    sleep(RETRY_DELAY).await;
                }
                Err(error) => return Err(error),
            }
        }
    }

    async fn accept(&mut self) -> io::Result<NamedPipeServer> {
        loop {
            let connection = self.pipe.connect().await;
            // 新管道先进入监听，旧客户端的断开或未完成读写不会污染下一连接。
            let next = serve_pipe(&self.name, &self.sid, false)?;
            let connected = std::mem::replace(&mut self.pipe, next);
            match connection {
                Ok(()) => return Ok(connected),
                Err(error) if retryable(&error) => continue,
                Err(error) => return Err(error),
            }
        }
    }
}

pub async fn elect(root: &Path) -> io::Result<Option<Host>> {
    reject_links(root)?;
    fs::create_dir_all(root)?;
    let root = fs::canonicalize(root)?;
    let lock_path = root.join("window-host.lock");
    reject_links(&lock_path)?;
    let election = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(lock_path)?;
    let sid =
        current_user_sid().map_err(|_| io::Error::other("无法读取当前 Windows 用户身份。"))?;
    let name = endpoint(&root, &sid);
    let request = Uuid::new_v4();
    let deadline = Instant::now() + STARTUP_TIMEOUT;
    loop {
        match election.try_lock() {
            Ok(()) => {
                return Ok(Some(Host {
                    _election: election,
                    listener: Listener::bind(name, sid, deadline).await?,
                }))
            }
            Err(TryLockError::Error(error)) => return Err(error),
            Err(TryLockError::WouldBlock) => {}
        }
        // 连接成功后需等原生窗口建好；WebView2 冷启动可能明显长于单次握手超时。
        let remaining = deadline.saturating_duration_since(Instant::now());
        match timeout(remaining, forward(&name, &sid, request)).await {
            Ok(Ok(OPENED)) => return Ok(None),
            Ok(Ok(CLOSING)) | Err(_) => {}
            Ok(Ok(INCOMPATIBLE)) => {
                return Err(io::Error::other(
                    "正在运行的版本不兼容，请正常退出原版本后重试。",
                ))
            }
            Ok(Ok(_)) => return Err(io::Error::other("现有宿主无法创建新窗口，请重试。")),
            Ok(Err(error)) if retryable(&error) => {}
            Ok(Err(error)) => return Err(error),
        }
        if Instant::now() >= deadline {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "原窗口暂未响应新建请求，请稍后再试。",
            ));
        }
        sleep(RETRY_DELAY).await;
    }
}

impl Host {
    pub fn start(self, app: tauri::AppHandle) {
        // 选主锁保留到整个宿主退出。监听异常停止也不会让另一个进程初始化共享服务。
        use tauri::Manager;
        app.manage(self._election);
        let mut listener = self.listener;
        tauri::async_runtime::spawn(async move {
            let mut opened = HashMap::new();
            while let Ok(mut pipe) = listener.accept().await {
                answer(&mut pipe, &mut opened, || {
                    let handle = app.clone();
                    async move {
                        tauri::async_runtime::spawn_blocking(move || {
                            crate::window_state::create_next(&handle)
                        })
                        .await
                        .map_err(|_| crate::error::Error::new("window_unavailable"))?
                    }
                })
                .await;
            }
        });
    }
}

async fn answer<F, T>(pipe: &mut NamedPipeServer, opened: &mut HashMap<Uuid, Instant>, create: F)
where
    F: FnOnce() -> T,
    T: std::future::Future<Output = crate::error::Result<()>>,
{
    let mut packet = [0; 20];
    if !matches!(
        timeout(IO_TIMEOUT, pipe.read_exact(&mut packet)).await,
        Ok(Ok(_))
    ) {
        return;
    }
    let reply = if &packet[..4] == PROTOCOL {
        let id = Uuid::from_slice(&packet[4..]).expect("fixed 16-byte request id");
        // 客户端可能在等候 WebView2 时退出；该请求仍以相同 ID 返回一次建窗结果。
        opened.retain(|_, time| time.elapsed() < STARTUP_TIMEOUT * 2);
        if let std::collections::hash_map::Entry::Vacant(entry) = opened.entry(id) {
            match create().await {
                Ok(()) => {
                    entry.insert(Instant::now());
                    OPENED
                }
                Err(error) if error.code == "host_exiting" => CLOSING,
                Err(_) => FAILED,
            }
        } else {
            OPENED
        }
    } else {
        INCOMPATIBLE
    };
    if pipe.write_u8(reply).await.is_ok() {
        let _ = timeout(IO_TIMEOUT, pipe.read_u8()).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn roots_elect_independently_and_retrying_one_request_creates_one_window() {
        let parent =
            std::env::temp_dir().join(format!("shiroha-native-window-host-{}", Uuid::new_v4()));
        let first = parent.join("a");
        let other = parent.join("b");
        let mut host = elect(&first).await.unwrap().unwrap();
        let alternate = elect(&other).await.unwrap().unwrap();
        let sid = current_user_sid().unwrap();
        let name = endpoint(&fs::canonicalize(&first).unwrap(), &sid);
        let requests = AtomicUsize::new(0);
        let id = Uuid::new_v4();
        // 首窗初始化尚未监听时，先前启动的转发进程可能已经退出。
        drop(ClientOptions::new().open(&name).unwrap());
        let server = async {
            let mut opened = HashMap::new();
            while opened.len() < 4 {
                let mut pipe = host.listener.accept().await.unwrap();
                answer(&mut pipe, &mut opened, || async {
                    requests.fetch_add(1, Ordering::Relaxed);
                    Ok(())
                })
                .await;
            }
        };
        let client = async {
            for _ in 0..2 {
                loop {
                    match forward(&name, &sid, id).await {
                        Ok(result) => {
                            assert_eq!(result, OPENED);
                            break;
                        }
                        Err(error) if retryable(&error) => sleep(RETRY_DELAY).await,
                        Err(error) => panic!("forward: {error}"),
                    }
                }
            }
            let (a, b, c) = tokio::join!(elect(&first), elect(&first), elect(&first));
            for result in [a, b, c] {
                assert!(result.unwrap().is_none());
            }
        };
        timeout(Duration::from_secs(10), async {
            tokio::join!(server, client);
        })
        .await
        .unwrap();
        assert_eq!(requests.load(Ordering::Relaxed), 4);
        drop(host);
        drop(alternate);
        drop(elect(&first).await.unwrap().unwrap());
        fs::remove_dir_all(&parent).unwrap();
    }
}
