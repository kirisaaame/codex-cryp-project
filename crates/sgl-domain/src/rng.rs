//! 随机源与 ID 源。生产环境由房间层注入 CSPRNG 和 UUID；测试可注入固定序列。

pub trait Rng {
    /// 返回 `[0, upper)` 内的整数，`upper` 必须大于 0。
    fn below(&mut self, upper: usize) -> usize;
}

pub trait IdSource {
    fn next_id(&mut self) -> String;
}
