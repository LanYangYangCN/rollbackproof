-- 回滚时忘了改回来，直接把新列删了：name 列再也回不来
ALTER TABLE users DROP COLUMN full_name;
