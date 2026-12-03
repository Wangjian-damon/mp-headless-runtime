## Summary / 变更说明

<!-- Briefly describe what this PR changes and why. -->

## Related Issue / 关联 Issue

Closes #

## Type of Change / 变更类型

- [ ] Bug fix (non-breaking) / 问题修复
- [ ] Ecosystem compatibility / 组件库或框架兼容增强
- [ ] New feature / 新功能
- [ ] Documentation / 文档与示例

## Verification Checklist / 提交前自检

- [ ] **Zero `node_modules` patching**: All shims live in `src/core/` or `src/providers/`, never mutating `node_modules` or user artifacts on disk.
- [ ] **Honest capabilities**: No fake-pass for unsupported visual/native capabilities.
- [ ] **PII redaction**: No sensitive tokens/keys/IDs introduced; evidence output stays redacted.
- [ ] **Tests passed**: `npm test` passes locally and new tests cover the change.
- [ ] **Package hygiene**: `npm pack --dry-run` contains no temporary files or screenshots from runs.
