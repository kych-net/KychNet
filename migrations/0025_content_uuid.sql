-- 普通内容页的 8 位短 UUID。
-- 字符集是 base64url: A-Z a-z 0-9 - _ (共 64 种),编码 6 字节随机数得到 8 位,
-- 搜索空间 2^48。项目页面来自 /项目/ 下的 Git 仓库,不存 contents 表,
-- 因此不会获得短 UUID。

-- /uuid/ 由短链产物独占；已有内容占用时终止迁移，避免构建清理误删。
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM contents WHERE lower(split_part(slug, '/', 1)) = 'uuid'
    ) THEN
        RAISE EXCEPTION 'contents 中存在 /uuid/ 路径，请先迁移这些内容后再启用短链接';
    END IF;
END $$;

ALTER TABLE contents ADD COLUMN IF NOT EXISTS short_uuid TEXT;

-- 给已有内容分配短码:把 id 与随机字节混合后取前 6 字节,
-- 再编码成 8 位 base64url。translate 把标准 base64 的 + / 换成 URL 安全的 - _。
UPDATE contents
SET short_uuid = translate(
    encode(
        substring(decode(md5(id::text || gen_random_uuid()::text), 'hex') from 1 for 6),
        'base64'
    ),
    '+/', '-_'
)
WHERE short_uuid IS NULL;

-- 48 bit 空间碰撞概率极低,但迁移仍兜底:反复重掷重复组直到全局唯一。
DO $$
DECLARE
    changed INT;
BEGIN
    LOOP
        UPDATE contents
        SET short_uuid = translate(
            encode(
                substring(decode(md5(id::text || gen_random_uuid()::text), 'hex') from 1 for 6),
                'base64'
            ),
            '+/', '-_'
        )
        WHERE short_uuid IN (
            SELECT short_uuid FROM contents GROUP BY short_uuid HAVING count(*) > 1
        );
        GET DIAGNOSTICS changed = ROW_COUNT;
        EXIT WHEN changed = 0;
    END LOOP;
END $$;

ALTER TABLE contents ALTER COLUMN short_uuid SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS contents_short_uuid_idx ON contents (short_uuid);
