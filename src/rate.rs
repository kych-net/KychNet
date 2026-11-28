use axum::http::HeaderMap;
use rand::seq::SliceRandom;
use sha2::{Digest, Sha256};
use std::borrow::Cow;
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Debug, Clone)]
pub struct TrustedProxyCidr {
    network: IpAddr,
    prefix: u8,
}

impl TrustedProxyCidr {
    pub fn parse(value: &str) -> Result<Self, String> {
        let (network, prefix) = value
            .split_once('/')
            .ok_or_else(|| format!("可信代理网段缺少前缀: {value}"))?;
        let network: IpAddr = network
            .trim()
            .parse()
            .map_err(|_| format!("可信代理 IP 非法: {value}"))?;
        let prefix: u8 = prefix
            .trim()
            .parse()
            .map_err(|_| format!("可信代理前缀非法: {value}"))?;
        let maximum = if network.is_ipv4() { 32 } else { 128 };
        if prefix > maximum {
            return Err(format!("可信代理前缀超出范围: {value}"));
        }
        Ok(Self { network, prefix })
    }

    fn contains(&self, address: IpAddr) -> bool {
        match (self.network, address) {
            (IpAddr::V4(network), IpAddr::V4(address)) => {
                let mask = u32::MAX.checked_shl(32 - self.prefix as u32).unwrap_or(0);
                (u32::from(network) & mask) == (u32::from(address) & mask)
            }
            (IpAddr::V6(network), IpAddr::V6(address)) => {
                let mask = u128::MAX.checked_shl(128 - self.prefix as u32).unwrap_or(0);
                (u128::from(network) & mask) == (u128::from(address) & mask)
            }
            (IpAddr::V4(_), IpAddr::V6(address)) => address
                .to_ipv4_mapped()
                .is_some_and(|address| self.contains(IpAddr::V4(address))),
            (IpAddr::V6(_network), IpAddr::V4(address)) => {
                self.contains(IpAddr::V6(address.to_ipv6_mapped()))
            }
        }
    }
}

fn canonical_ip(address: IpAddr) -> IpAddr {
    match address {
        IpAddr::V6(address) => address
            .to_ipv4_mapped()
            .map(IpAddr::V4)
            .unwrap_or(IpAddr::V6(address)),
        address => address,
    }
}

pub fn resolve_client_ip(
    trust_proxy_headers: bool,
    trusted_proxies: &[TrustedProxyCidr],
    headers: &HeaderMap,
    peer: SocketAddr,
) -> String {
    let peer_ip = canonical_ip(peer.ip());
    if !trust_proxy_headers
        || !trusted_proxies
            .iter()
            .any(|network| network.contains(peer_ip))
    {
        return peer_ip.to_string();
    }
    let Some(value) = headers
        .get("x-forwarded-for")
        .and_then(|value| value.to_str().ok())
    else {
        return peer_ip.to_string();
    };
    let mut current = peer_ip;
    for hop in value.split(',').rev() {
        let Ok(address) = hop.trim().parse::<IpAddr>() else {
            return peer_ip.to_string();
        };
        current = canonical_ip(address);
        if !trusted_proxies
            .iter()
            .any(|network| network.contains(current))
        {
            break;
        }
    }
    current.to_string()
}

/// 允许同时跟踪的 key 数量上限。超过后随机淘汰四分之一。
///
/// 有这个上限才不会反过来变成 DoS：限流器自己不能被海量不同 key 撑爆。
const MAX_KEYS: usize = 20_000;
/// 单个 key 最多原样保存 512 字节；更长的外部输入先折叠成固定长度摘要。
/// 这样 MAX_KEYS 不仅限制条目数，也约束 HashMap 键的总字节量。
pub const MAX_RATE_KEY_BYTES: usize = 512;
/// 注册用户名为 3-32 个字符，UTF-8 最多 128 字节。登录入口在查库和拼 key
/// 前先用同一上限拒绝超长输入，避免请求体大小的上限变成限流 key 的大小。
pub const MAX_LOGIN_USERNAME_BYTES: usize = 128;

/// 登录接口使用的有界用户名 key；超长输入返回 None，由调用方返回与普通登录
/// 失败相同的响应，不暴露额外校验语义。
pub fn login_key(username: &str) -> Option<String> {
    let trimmed = username.trim();
    if trimmed.len() > MAX_LOGIN_USERNAME_BYTES {
        return None;
    }
    Some(trimmed.to_string())
}

/// 长 key 不直接丢弃（那会让攻击者换后缀绕过限流），而是用 SHA-256 折叠。
/// `check` 与 `reset` 必须共用同一规范化，才能清掉成功登录对应的计数。
fn bounded_key(key: &str) -> Cow<'_, str> {
    if key.len() <= MAX_RATE_KEY_BYTES {
        Cow::Borrowed(key)
    } else {
        Cow::Owned(format!(
            "sha256:{}",
            hex::encode(Sha256::digest(key.as_bytes()))
        ))
    }
}

/// 进程内固定窗口限流器。
///
/// 只覆盖「单个实例内的暴力尝试」：进程重启后计数丢失，多实例部署时每台各自计数。
/// 需要跨实例统一限流请换 Redis 之类的集中存储，不要指望这里。
///
/// 之所以自己写而不是引第三方 crate：这里只需要「按 key 计数 + 超时清零」，
/// 而且必须给它加一个 key 数量上限（现成限流库大多没有）。
#[derive(Clone, Default)]
pub struct RateLimiter {
    slots: Arc<Mutex<HashMap<String, Window>>>,
}

struct Window {
    count: u32,
    until: Instant,
}

impl RateLimiter {
    /// 记一次请求。放行返回 `None`；超额返回 `Some(还需等待多久)`。
    ///
    /// 超限时窗口不会顺延，所以等待时间不会随着攻击者继续尝试而无限拉长。
    pub fn check(&self, key: &str, max: u32, window: Duration) -> Option<Duration> {
        let now = Instant::now();
        let key = bounded_key(key);
        // 中毒的锁也要继续工作：限流器宁可退化成「按当前计数判断」，
        // 也不能因为别处 panic 就 panic 或永久放行。
        let mut slots = self.slots.lock().unwrap_or_else(|e| e.into_inner());

        if slots.len() >= MAX_KEYS {
            evict_expired(&mut slots, now);
            if slots.len() >= MAX_KEYS {
                evict_random(&mut slots);
            }
        }

        let slot = slots.entry(key.into_owned()).or_insert(Window {
            count: 0,
            until: now + window,
        });
        if now >= slot.until {
            slot.count = 0;
            slot.until = now + window;
        }
        slot.count += 1;

        if slot.count > max {
            Some(slot.until.saturating_duration_since(now))
        } else {
            None
        }
    }

    /// 清掉某个 key 的计数。用于「验证成功后解除锁定」。
    pub fn reset(&self, key: &str) {
        let key = bounded_key(key);
        let mut slots = self.slots.lock().unwrap_or_else(|e| e.into_inner());
        slots.remove(key.as_ref());
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.slots.lock().unwrap_or_else(|e| e.into_inner()).len()
    }
}

fn evict_expired(slots: &mut HashMap<String, Window>, now: Instant) {
    slots.retain(|_, window| now < window.until);
}

/// 表满且没有过期项时，随机淘汰四分之一，给新 key 腾位置。
///
/// WHY: 旧实现按「最早到期」淘汰，分布式洪水用海量短窗口新键就能把受害者
/// 较早创建的长窗口计数器确定性地挤出表，使限流形同虚设；随机淘汰让攻击者
/// 无法瞄准特定 key，只能靠概率碰运气。
fn evict_random(slots: &mut HashMap<String, Window>) {
    let mut keys: Vec<String> = slots.keys().cloned().collect();
    keys.shuffle(&mut rand::thread_rng());
    let remove = (keys.len() / 4).max(1);
    for key in keys.into_iter().take(remove) {
        slots.remove(&key);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forwarded_ip_uses_the_first_untrusted_hop() {
        let proxies = [
            TrustedProxyCidr::parse("127.0.0.0/8").unwrap(),
            TrustedProxyCidr::parse("10.0.0.0/8").unwrap(),
        ];
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-forwarded-for",
            "198.51.100.7, 203.0.113.8, 10.0.0.2".parse().unwrap(),
        );
        let peer: SocketAddr = "127.0.0.1:8080".parse().unwrap();
        assert_eq!(
            resolve_client_ip(true, &proxies, &headers, peer),
            "203.0.113.8"
        );

        headers.insert("x-forwarded-for", "198.51.100.7".parse().unwrap());
        assert_eq!(
            resolve_client_ip(true, &proxies, &headers, peer),
            "198.51.100.7"
        );
    }

    #[test]
    fn forwarded_ip_is_ignored_without_a_trusted_direct_peer() {
        let proxies = [TrustedProxyCidr::parse("127.0.0.0/8").unwrap()];
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", "198.51.100.7".parse().unwrap());
        let peer: SocketAddr = "192.0.2.4:8080".parse().unwrap();
        assert_eq!(
            resolve_client_ip(true, &proxies, &headers, peer),
            "192.0.2.4"
        );
        assert_eq!(
            resolve_client_ip(false, &proxies, &headers, peer),
            "192.0.2.4"
        );
    }

    #[test]
    fn trusted_proxy_cidrs_validate_prefixes_and_ipv6() {
        assert!(TrustedProxyCidr::parse("127.0.0.1").is_err());
        assert!(TrustedProxyCidr::parse("127.0.0.0/33").is_err());
        assert!(TrustedProxyCidr::parse("::1/129").is_err());
        let proxy = TrustedProxyCidr::parse("2001:db8::/32").unwrap();
        assert!(proxy.contains("2001:db8::1".parse().unwrap()));
        assert!(!proxy.contains("2001:db9::1".parse().unwrap()));
    }

    #[test]
    fn allows_up_to_max_then_blocks() {
        let limiter = RateLimiter::default();
        for _ in 0..3 {
            assert!(limiter.check("k", 3, Duration::from_secs(60)).is_none());
        }
        let retry = limiter.check("k", 3, Duration::from_secs(60));
        assert!(retry.is_some());
        // 继续尝试不会把窗口推后。
        assert!(retry.unwrap() <= Duration::from_secs(60));
    }

    #[test]
    fn counters_are_independent_per_key() {
        let limiter = RateLimiter::default();
        assert!(limiter.check("a", 1, Duration::from_secs(60)).is_none());
        assert!(limiter.check("a", 1, Duration::from_secs(60)).is_some());
        assert!(limiter.check("b", 1, Duration::from_secs(60)).is_none());
    }

    #[test]
    fn window_resets_after_it_elapses() {
        let limiter = RateLimiter::default();
        assert!(limiter.check("k", 1, Duration::ZERO).is_none());
        assert!(
            limiter.check("k", 1, Duration::ZERO).is_none(),
            "窗口过期后应重新计数"
        );
    }

    #[test]
    fn reset_clears_the_counter() {
        let limiter = RateLimiter::default();
        assert!(limiter.check("k", 1, Duration::from_secs(60)).is_none());
        assert!(limiter.check("k", 1, Duration::from_secs(60)).is_some());
        limiter.reset("k");
        assert!(limiter.check("k", 1, Duration::from_secs(60)).is_none());
    }

    #[test]
    fn table_stays_bounded_under_key_flooding() {
        let limiter = RateLimiter::default();
        for i in 0..(MAX_KEYS as u32 * 2) {
            limiter.check(&format!("flood-{i}"), 100, Duration::from_secs(60));
        }
        assert!(
            limiter.len() <= MAX_KEYS,
            "限流器自身被撑爆: {}",
            limiter.len()
        );
    }

    #[test]
    fn eviction_removes_a_quarter_of_keys() {
        let now = Instant::now();
        let mut slots = HashMap::new();
        for i in 0..100 {
            slots.insert(
                format!("k{i}"),
                Window {
                    count: 1,
                    until: now + Duration::from_secs(60),
                },
            );
        }
        evict_random(&mut slots);
        assert_eq!(slots.len(), 75, "应随机淘汰四分之一");
    }

    #[test]
    fn long_keys_are_hashed_and_reset_consistently() {
        let limiter = RateLimiter::default();
        let key = format!("login:user:{}", "x".repeat(MAX_RATE_KEY_BYTES * 2));
        assert!(limiter.check(&key, 1, Duration::from_secs(60)).is_none());
        assert!(limiter.check(&key, 1, Duration::from_secs(60)).is_some());
        let stored = limiter.slots.lock().unwrap();
        assert_eq!(stored.len(), 1);
        let stored_key = stored.keys().next().unwrap();
        assert!(stored_key.len() <= MAX_RATE_KEY_BYTES);
        assert!(stored_key.starts_with("sha256:"));
        drop(stored);
        limiter.reset(&key);
        assert!(limiter.check(&key, 1, Duration::from_secs(60)).is_none());
    }

    #[test]
    fn hashing_does_not_merge_distinct_long_keys() {
        let limiter = RateLimiter::default();
        let prefix = "x".repeat(MAX_RATE_KEY_BYTES);
        assert!(limiter
            .check(&format!("{prefix}a"), 1, Duration::from_secs(60))
            .is_none());
        assert!(limiter
            .check(&format!("{prefix}b"), 1, Duration::from_secs(60))
            .is_none());
        assert_eq!(limiter.len(), 2);
    }

    #[test]
    fn login_username_key_is_bounded_before_allocation() {
        assert_eq!(login_key("  Alice "), Some("Alice".to_string()));
        assert_ne!(login_key("Alice"), login_key("alice"));
        assert!(login_key(&"界".repeat(42)).is_some()); // 126 UTF-8 bytes
        assert!(login_key(&"界".repeat(43)).is_none());
        assert!(login_key(&"a".repeat(MAX_LOGIN_USERNAME_BYTES + 1)).is_none());
    }
}
