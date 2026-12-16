---
"@ventostack/integration": patch
---

fix(integration): 微信支付 Webhook 验签补充时间戳容差窗口（默认 5 分钟，防重放，可通过 `config.timestampTolerance` 覆盖）
