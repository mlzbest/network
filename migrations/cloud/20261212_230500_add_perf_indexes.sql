-- 性能索引（2026-12-12）：纯 DDL 幂等，可重复执行。
-- 未读部分索引服务 markAsRead/summaries unread（只含未读行）；
-- conversations 双侧索引服务列表 OR 查询+排序与 RLS；
-- sender+时间服务按发送者最近消息；email 普通索引服务登录回落/找回反查
-- （占位邮箱可能与真实邮箱重叠，故不上 UNIQUE）。
CREATE INDEX IF NOT EXISTS idx_messages_unread ON public.messages (conversation_id, sender_id) WHERE read_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_conversations_user1_last ON public.conversations (user1_id, last_message_at DESC);
CREATE INDEX IF NOT EXISTS idx_conversations_user2_last ON public.conversations (user2_id, last_message_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_sender_created ON public.messages (sender_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_profiles_email ON public.profiles (email);

-- summaries 瘦身：visible_count 前端只判 ===0，改 bool_or 免计数聚合；摘要 content 截断 100 字。
DROP FUNCTION IF EXISTS public.get_conversation_summaries();

CREATE FUNCTION public.get_conversation_summaries()
RETURNS TABLE (
  conversation_id UUID,
  visible_count BIGINT,
  unread_count BIGINT,
  last_visible_revoked BOOLEAN,
  last_visible_content TEXT,
  last_visible_content_type TEXT,
  last_visible_media_url TEXT
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  WITH mine AS (
    SELECT d.message_id FROM message_deletes d WHERE d.user_id = auth.uid()
  ),
  hidden AS (
    SELECT v.message_id FROM message_visibility v WHERE v.user_id = auth.uid()
  ),
  ranked AS (
    SELECT m.conversation_id,
           m.id,
           m.read_at,
           m.sender_id,
           m.revoked_at,
           m.content,
           m.content_type,
           m.media_url,
           ROW_NUMBER() OVER (
             PARTITION BY m.conversation_id
             ORDER BY m.created_at DESC, m.id DESC
           ) AS rn
    FROM messages m
    WHERE NOT EXISTS (SELECT 1 FROM mine x WHERE x.message_id = m.id)
      AND NOT EXISTS (SELECT 1 FROM hidden h WHERE h.message_id = m.id)
      AND EXISTS (
        SELECT 1 FROM conversations c
        WHERE c.id = m.conversation_id
          AND (c.user1_id = auth.uid() OR c.user2_id = auth.uid())
      )
      AND NOT EXISTS (
        SELECT 1 FROM conversation_deletes cd
        WHERE cd.conversation_id = m.conversation_id AND cd.user_id = auth.uid()
      )
  )
  SELECT r.conversation_id,
         COALESCE(BOOL_OR(r.rn = 1), FALSE)::int AS visible_count,
         COUNT(*) FILTER (WHERE r.read_at IS NULL AND r.sender_id <> auth.uid()) AS unread_count,
         COALESCE(BOOL_OR(r.revoked_at IS NOT NULL) FILTER (WHERE r.rn = 1), FALSE) AS last_visible_revoked,
         MAX(left(r.content, 100)) FILTER (WHERE r.rn = 1) AS last_visible_content,
         MAX(r.content_type) FILTER (WHERE r.rn = 1) AS last_visible_content_type,
         MAX(r.media_url) FILTER (WHERE r.rn = 1) AS last_visible_media_url
  FROM ranked r
  GROUP BY r.conversation_id;
$$;
