-- 默认值恢复成了另一个值，不是「撤销」
ALTER TABLE users ALTER COLUMN email SET DEFAULT 'unknown';
