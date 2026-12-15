use serde::Serialize;
use std::collections::BTreeMap;

use crate::cmd::run_cmd;
use crate::error::AppResult;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalPortInfo {
    pub port: u16,
    pub process: String,
    pub pid: String,
    pub url: String,
}

/// Parses `lsof -nP -iTCP -sTCP:LISTEN` output into unique localhost listening ports.
pub fn parse_lsof_ports(stdout: &str) -> Vec<LocalPortInfo> {
    let mut by_port: BTreeMap<u16, LocalPortInfo> = BTreeMap::new();

    for line in stdout.lines().skip(1) {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 9 {
            continue;
        }
        let process = cols[0].to_string();
        let pid = cols[1].to_string();
        // Typically cols[8] is e.g. "127.0.0.1:5173" or "*:3000" or "[::1]:3000"
        let addr = cols[8];
        let Some((_, port_str)) = addr.rsplit_once(':') else {
            continue;
        };
        let Ok(port) = port_str.parse::<u16>() else {
            continue;
        };
        // Skip system/ephemeral noise and our own Vite dev port 1420
        if port < 1024 || port == 1420 {
            continue;
        }
        by_port.entry(port).or_insert_with(|| LocalPortInfo {
            port,
            process,
            pid,
            url: format!("http://localhost:{port}"),
        });
    }

    by_port.into_values().collect()
}

pub async fn discover_local_ports() -> AppResult<Vec<LocalPortInfo>> {
    match run_cmd("lsof", &["-nP", "-iTCP", "-sTCP:LISTEN"], None, true).await {
        Ok(out) => Ok(parse_lsof_ports(&out)),
        Err(_) => Ok(Vec::new()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_dev_server_ports_from_lsof() {
        let sample = "\
COMMAND   PID   USER   FD   TYPE DEVICE SIZE/OFF NODE NAME
node    12345 jorden   21u  IPv4 0x1234      0t0  TCP 127.0.0.1:5173 (LISTEN)
node    12346 jorden   22u  IPv6 0x1235      0t0  TCP [::1]:3000 (LISTEN)
vite    12347 jorden   23u  IPv4 0x1236      0t0  TCP 127.0.0.1:1420 (LISTEN)
Control  400  jorden   10u  IPv4 0x1237      0t0  TCP *:80 (LISTEN)
";
        let ports = parse_lsof_ports(sample);
        assert_eq!(ports.len(), 2);
        assert_eq!(ports[0].port, 3000);
        assert_eq!(ports[1].port, 5173);
        assert_eq!(ports[1].url, "http://localhost:5173");
    }
}
