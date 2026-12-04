# 采样归档 · Collection archives

原始请求、回包、采样尝试和入库收据按批次保存在[公开采样归档](https://github.com/Ikaleio/lm-detector-collections#batches)。[首批归档索引](https://github.com/Ikaleio/lm-detector-collections/blob/archive-2026-12-05/index.json)记录 58 个批次的固定下载地址、SHA-256 和文件数。

下载所需批次，用 `shasum -a 256 <archive>` 对照索引校验，再从仓库根目录运行 `tar --zstd -xf <archive>`。解压会恢复原来的 `data/collections/<batch>/` 路径。

The [public collection archive](https://github.com/Ikaleio/lm-detector-collections#batches) contains the original sampling requests, responses, attempts and enrollment receipts. The [initial index](https://github.com/Ikaleio/lm-detector-collections/blob/archive-2026-12-05/index.json) lists versioned URLs, SHA-256 checksums and file counts for all 58 batches.

Download the batch you need, verify it with `shasum -a 256 <archive>`, and run `tar --zstd -xf <archive>` from the repository root. The archive restores the original `data/collections/<batch>/` path.
