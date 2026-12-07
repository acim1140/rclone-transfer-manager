use serde::Serialize;
use std::net::Ipv4Addr;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkAdapter {
    pub id: String,
    pub name: String,
    pub description: String,
    pub ipv4: Vec<String>,
    pub gateway: Option<String>,
    pub interface_type: u32,
    pub connected: bool,
    pub eligible: bool,
    pub transmit_link_speed: u64,
    pub receive_link_speed: u64,
    pub metric: u32,
    pub received_bytes: Option<u64>,
    pub sent_bytes: Option<u64>,
}

#[cfg(target_os = "windows")]
pub fn discover_adapters() -> Result<Vec<NetworkAdapter>, String> {
    use std::ffi::CStr;
    use std::mem::size_of;
    use std::ptr::null;

    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetAdaptersAddresses,
        IP_ADAPTER_ADDRESSES_LH,
        GAA_FLAG_INCLUDE_GATEWAYS,
    };

    use windows_sys::Win32::Networking::WinSock::{
        AF_INET, SOCKADDR_IN, SOCKET_ADDRESS,
    };

    unsafe fn wide_string(ptr: *const u16) -> String {
        if ptr.is_null() {
            return String::new();
        }

        let mut len = 0;

        while unsafe { *ptr.add(len) } != 0 {
            len += 1;
        }

        String::from_utf16_lossy(
            unsafe { std::slice::from_raw_parts(ptr, len) }
        )
    }

    fn read_ipv4(address: &SOCKET_ADDRESS) -> Option<Ipv4Addr> {
        if address.lpSockaddr.is_null()
            || address.iSockaddrLength < size_of::<SOCKADDR_IN>() as i32
        {
            return None;
        }

        let socket = unsafe {
            &*(address.lpSockaddr as *const SOCKADDR_IN)
        };

        if socket.sin_family != AF_INET {
            return None;
        }

        let raw = unsafe { socket.sin_addr.S_un.S_addr };

        Some(Ipv4Addr::from(raw.to_ne_bytes()))
    }

    let mut size = 15_360u32;

    for _ in 0..4 {
        let mut buffer = vec![0u64; (size as usize).div_ceil(8)];

        let first = buffer.as_mut_ptr()
            as *mut IP_ADAPTER_ADDRESSES_LH;

        let status = unsafe {
            GetAdaptersAddresses(
                AF_INET as u32,
                GAA_FLAG_INCLUDE_GATEWAYS,
                null(),
                first,
                &mut size,
            )
        };

        if status == 111 {
            continue;
        }

        if status == 232 {
            return Ok(Vec::new());
        }

        if status != 0 {
            return Err(format!(
                "GetAdaptersAddresses failed: {}",
                status
            ));
        }

        let mut adapters = Vec::new();
        let mut current = first;

        while !current.is_null() {
            let adapter = unsafe { &*current };

            let id = if adapter.AdapterName.is_null() {
                String::new()
            } else {
                unsafe {
                    CStr::from_ptr(adapter.AdapterName.cast())
                }
                .to_string_lossy()
                .into_owned()
            };

            let mut ipv4 = Vec::new();
            let mut unicast = adapter.FirstUnicastAddress;

            while !unicast.is_null() {
                let address = unsafe { &*unicast };

                if address.DadState == 4 {
                    if let Some(ip) = read_ipv4(&address.Address) {
                        if !ip.is_loopback()
                            && !ip.is_unspecified()
                            && !ip.is_link_local()
                            && !ip.is_multicast()
                        {
                            ipv4.push(ip.to_string());
                        }
                    }
                }

                unicast = address.Next;
            }

            ipv4.sort();
            ipv4.dedup();

            let mut gateway = None;
            let mut entry = adapter.FirstGatewayAddress;

            while !entry.is_null() {
                let address = unsafe { &*entry };

                if let Some(ip) = read_ipv4(&address.Address) {
                    if !ip.is_unspecified() {
                        gateway = Some(ip.to_string());
                        break;
                    }
                }

                entry = address.Next;
            }

            let connected = adapter.OperStatus == 1;

            let supported_type = matches!(
                adapter.IfType,
                6 | 71 | 243 | 244
            );

            let eligible = connected
                && supported_type
                && !id.is_empty()
                && !ipv4.is_empty()
                && gateway.is_some();

            // Read native 64-bit interface counters, without spawning a process.
            use windows_sys::Win32::NetworkManagement::IpHelper::{GetIfEntry2, MIB_IF_ROW2};
            let mut row: MIB_IF_ROW2 = unsafe { std::mem::zeroed() };
            row.InterfaceLuid = adapter.Luid;
            let counters_ok = unsafe { GetIfEntry2(&mut row) } == 0;
            adapters.push(NetworkAdapter {
                id,
                name: unsafe {
                    wide_string(adapter.FriendlyName)
                },
                description: unsafe {
                    wide_string(adapter.Description)
                },
                ipv4,
                gateway,
                interface_type: adapter.IfType,
                connected,
                eligible,
                transmit_link_speed: adapter.TransmitLinkSpeed,
                receive_link_speed: adapter.ReceiveLinkSpeed,
                metric: adapter.Ipv4Metric,
                received_bytes: counters_ok.then_some(row.InOctets),
                sent_bytes: counters_ok.then_some(row.OutOctets),
            });

            current = adapter.Next;
        }

        adapters.sort_by_key(|a| (!a.eligible, a.metric));

        return Ok(adapters);
    }

    Err("Network adapter buffer changed repeatedly".into())
}

#[cfg(not(target_os = "windows"))]
pub fn discover_adapters() -> Result<Vec<NetworkAdapter>, String> {
    Err("Native network discovery is currently Windows-only".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[cfg(target_os = "windows")]
    fn discover_windows_adapters() {
        let adapters = discover_adapters()
            .expect("Network discovery failed");

        for adapter in &adapters {
            println!("{:#?}", adapter);
        }

        for adapter in adapters.iter().filter(|a| a.eligible) {
            assert!(adapter.connected);
            assert!(!adapter.ipv4.is_empty());
            assert!(adapter.gateway.is_some());
        }
    }
}