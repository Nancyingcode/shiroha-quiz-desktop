use crate::error::{Error, Result};
use std::{
    mem::size_of,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
};
use windows_sys::Win32::{
    Foundation::{LocalFree, HANDLE},
    Security::{
        Authorization::ConvertSidToStringSidW, GetTokenInformation, TokenUser, PSID,
        TOKEN_INFORMATION_CLASS, TOKEN_QUERY, TOKEN_USER,
    },
    System::Threading::{GetCurrentProcess, OpenProcessToken},
};
const ISOLATION_ERROR: &str = "codebuddy_isolation_failed";

pub(crate) fn current_user_sid() -> Result<String> {
    // SAFETY: 当前进程伪句柄仅用于打开只读 token，不转移所有权。
    let token = process_token(unsafe { GetCurrentProcess() })?;
    token_user_sid(&token)
}

pub(crate) fn token_user_sid(token: &OwnedHandle) -> Result<String> {
    let information = token_information(token, TokenUser)?;
    // SAFETY: 查询类型为 TOKEN_USER，缓冲区按机器字对齐并在调用期间存活。
    let user = unsafe { &*information.as_ptr().cast::<TOKEN_USER>() };
    sid_string(user.User.Sid)
}

pub(crate) fn process_token(process: HANDLE) -> Result<OwnedHandle> {
    let mut raw = std::ptr::null_mut();
    // SAFETY: process 来自有效进程句柄；仅请求查询权，输出指针可写。
    if unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut raw) } == 0 {
        return Err(Error::new(ISOLATION_ERROR));
    }
    // SAFETY: 成功返回新的独占 token 句柄。
    Ok(unsafe { OwnedHandle::from_raw_handle(raw) })
}

pub(crate) fn token_information(
    token: &OwnedHandle,
    kind: TOKEN_INFORMATION_CLASS,
) -> Result<Vec<usize>> {
    let mut required = 0;
    // SAFETY: 零长度查询只取得所需字节数，token 在调用期间存活。
    unsafe {
        GetTokenInformation(
            token.as_raw_handle(),
            kind,
            std::ptr::null_mut(),
            0,
            &mut required,
        )
    };
    if required == 0 || required > 65_536 {
        return Err(Error::new(ISOLATION_ERROR));
    }
    let mut buffer = vec![0usize; (required as usize).div_ceil(size_of::<usize>())];
    // SAFETY: 已按系统报告的大小分配并对齐，查询不会越界写入。
    if unsafe {
        GetTokenInformation(
            token.as_raw_handle(),
            kind,
            buffer.as_mut_ptr().cast(),
            required,
            &mut required,
        )
    } == 0
    {
        return Err(Error::new(ISOLATION_ERROR));
    }
    Ok(buffer)
}

pub(crate) struct LocalAllocation(pub(crate) *mut std::ffi::c_void);
impl Drop for LocalAllocation {
    fn drop(&mut self) {
        // SAFETY: 仅包装由 Windows LocalAlloc 系列接口返回的独占分配。
        unsafe { LocalFree(self.0) };
    }
}

pub(crate) fn sid_string(sid: PSID) -> Result<String> {
    let mut pointer = std::ptr::null_mut();
    // SAFETY: SID 来自成功的系统调用，输出字符串由 LocalFree 负责释放。
    if unsafe { ConvertSidToStringSidW(sid, &mut pointer) } == 0 {
        return Err(Error::new(ISOLATION_ERROR));
    }
    let allocation = LocalAllocation(pointer.cast());
    let mut length = 0;
    // SAFETY: 系统保证返回 NUL 终止的 SID 字符串；每次读取都在该分配内。
    while unsafe { *pointer.add(length) } != 0 {
        length += 1;
    }
    // SAFETY: length 是上述终止符之前的有效 UTF-16 元素数。
    let result = String::from_utf16(unsafe { std::slice::from_raw_parts(pointer, length) })
        .map_err(|_| Error::new(ISOLATION_ERROR));
    drop(allocation);
    result
}
