-- 参与者越权写收口（2026-12-12 审查中危遗留）：
-- 此前 messages UPDATE 策略只验「发送者本人」或「会话参与者」，且无列级限制：
-- 接收者可改对方消息任意列（content/revoked_at…），发送者可给自己消息标已读
-- 伪造回执；参与者还可直接 DELETE 消息/整会话，单方抹掉双方历史。
-- 本 migration：
--  1) messages/conversations UPDATE 列级授权收紧（只授前端实测在用的列，
--     会话成员列 user1_id/user2_id 不再可改）；
--  2) messages BEFORE UPDATE 触发器强制角色语义：撤回仅发送者（未读+2 分钟窗口）、
--     已读/送达仅接收者、其余列不可变、不可取消撤回/已读、送达时间保留首次值；
--  3) messages BEFORE INSERT 触发器：回执/撤回状态不许 insert 伪造，
--     delivered_at 由服务端生成，引用目标必须同会话；
--  4) 撤掉 messages/conversations 客户端 DELETE（策略+授权），
--     删除走软删标记 + purge_conversation_if_both_deleted（SECURITY DEFINER）双删清理；
--  5) conversation_deletes/message_deletes INSERT 增加参与者校验
--     （与 message_visibility 20261012_120000 同口径）。
-- service_role / 平台后台（auth.uid() 为 NULL）不受触发器限制，找回/清理函数照常。
-- 全部幂等：DROP POLICY/TRIGGER IF EXISTS + REVOKE/GRANT + CREATE OR REPLACE 可重复执行。
-- 部署顺序：与新前端同批或其后均可（前端已按此语义调用）；旧前端硬删路径本就不存在。

-- 1) 列级 UPDATE 授权 -------------------------------------------------------
REVOKE UPDATE ON public.messages FROM anon, authenticated;
GRANT UPDATE (read_at, delivered_at, revoked_at) ON public.messages TO authenticated;

REVOKE UPDATE ON public.conversations FROM anon, authenticated;
GRANT UPDATE (last_message, last_message_at) ON public.conversations TO authenticated;

-- 2) messages UPDATE 策略按角色拆分（列语义由触发器兜底） -------------------
DROP POLICY IF EXISTS senders_update_own_messages ON public.messages;
CREATE POLICY senders_update_own_messages ON public.messages
  FOR UPDATE TO authenticated
  USING (sender_id = auth.uid())
  WITH CHECK (sender_id = auth.uid());

DROP POLICY IF EXISTS receivers_mark_read_messages ON public.messages;
CREATE POLICY receivers_mark_read_messages ON public.messages
  FOR UPDATE TO authenticated
  USING (
    sender_id <> auth.uid()
    AND EXISTS (
      SELECT 1 FROM public.conversations c
      WHERE c.id = messages.conversation_id
        AND (c.user1_id = auth.uid() OR c.user2_id = auth.uid())
    )
  )
  WITH CHECK (
    sender_id <> auth.uid()
    AND EXISTS (
      SELECT 1 FROM public.conversations c
      WHERE c.id = messages.conversation_id
        AND (c.user1_id = auth.uid() OR c.user2_id = auth.uid())
    )
  );

DROP POLICY IF EXISTS users_update_conversations ON public.conversations;
CREATE POLICY users_update_conversations ON public.conversations
  FOR UPDATE TO authenticated
  USING (auth.uid() = user1_id OR auth.uid() = user2_id)
  WITH CHECK (auth.uid() = user1_id OR auth.uid() = user2_id);

-- 3) messages UPDATE 角色触发器 ---------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_message_update()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  o jsonb := to_jsonb(OLD);
  n jsonb := to_jsonb(NEW);
  k text;
  uid uuid := auth.uid();
BEGIN
  -- service_role / 平台后台直连不受限（auth.uid() 为 NULL）
  IF uid IS NULL THEN
    RETURN NEW;
  END IF;

  -- 除回执/撤回三列外全部不可变（content/sender_id/conversation_id/成员归属等）
  FOR k IN SELECT jsonb_object_keys(o) LOOP
    IF k NOT IN ('read_at', 'delivered_at', 'revoked_at')
       AND (o -> k) IS DISTINCT FROM (n -> k) THEN
      RAISE EXCEPTION 'messages.% 不允许客户端修改', k USING ERRCODE = '42501';
    END IF;
  END LOOP;

  IF NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
    -- 撤回：仅发送者、未撤回、对方未读、2 分钟窗口内、不可与回执同批改
    IF uid <> OLD.sender_id THEN
      RAISE EXCEPTION '只能撤回自己发出的消息' USING ERRCODE = '42501';
    END IF;
    IF OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL THEN
      RAISE EXCEPTION '不可取消或重复撤回' USING ERRCODE = '42501';
    END IF;
    IF OLD.read_at IS NOT NULL THEN
      RAISE EXCEPTION '对方已读，不可撤回' USING ERRCODE = '42501';
    END IF;
    IF OLD.created_at <= now() - interval '2 minutes' THEN
      RAISE EXCEPTION '已超过撤回时限' USING ERRCODE = '42501';
    END IF;
    IF NEW.read_at IS DISTINCT FROM OLD.read_at
       OR NEW.delivered_at IS DISTINCT FROM OLD.delivered_at THEN
      RAISE EXCEPTION '撤回不能与回执同批更新' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.read_at IS DISTINCT FROM OLD.read_at
     OR NEW.delivered_at IS DISTINCT FROM OLD.delivered_at THEN
    -- 回执：仅接收者（会话参与者且非发送者）
    IF uid = OLD.sender_id THEN
      RAISE EXCEPTION '发送者不能给自己消息标已读/送达' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM public.conversations c
      WHERE c.id = OLD.conversation_id
        AND (c.user1_id = uid OR c.user2_id = uid)
    ) THEN
      RAISE EXCEPTION '非会话参与者' USING ERRCODE = '42501';
    END IF;
    IF NEW.read_at IS DISTINCT FROM OLD.read_at THEN
      IF OLD.read_at IS NOT NULL OR NEW.read_at IS NULL THEN
        RAISE EXCEPTION '不可取消或改写已读时间' USING ERRCODE = '42501';
      END IF;
    END IF;
    -- 送达时间保留首次值：前端标已读时顺带传 delivered_at=now，不覆盖原始送达时刻
    IF OLD.delivered_at IS NOT NULL THEN
      NEW.delivered_at := OLD.delivered_at;
    ELSIF NEW.delivered_at IS NULL AND OLD.delivered_at IS NOT NULL THEN
      RAISE EXCEPTION '不可取消送达时间' USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS guard_message_update ON public.messages;
CREATE TRIGGER guard_message_update
  BEFORE UPDATE ON public.messages
  FOR EACH ROW EXECUTE FUNCTION public.guard_message_update();

-- 4) messages INSERT 触发器：回执不许伪造 -----------------------------------
CREATE OR REPLACE FUNCTION public.guard_message_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;
  NEW.read_at := NULL;
  NEW.revoked_at := NULL;
  NEW.delivered_at := now();
  IF NEW.reply_to_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.messages m
    WHERE m.id = NEW.reply_to_id AND m.conversation_id = NEW.conversation_id
  ) THEN
    RAISE EXCEPTION '引用消息不在本会话' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS guard_message_insert ON public.messages;
CREATE TRIGGER guard_message_insert
  BEFORE INSERT ON public.messages
  FOR EACH ROW EXECUTE FUNCTION public.guard_message_insert();

-- 5) 客户端硬删收口 ----------------------------------------------------------
DROP POLICY IF EXISTS users_delete_messages ON public.messages;
REVOKE DELETE ON public.messages FROM anon, authenticated;

DROP POLICY IF EXISTS users_delete_conversations ON public.conversations;
REVOKE DELETE ON public.conversations FROM anon, authenticated;

-- 6) 软删标记 INSERT 参与者校验 ----------------------------------------------
DROP POLICY IF EXISTS users_insert_conversation_deletes ON public.conversation_deletes;
CREATE POLICY users_insert_conversation_deletes ON public.conversation_deletes
  FOR INSERT TO authenticated
  WITH CHECK (
    user_id = auth.uid()
    AND EXISTS (
      SELECT 1 FROM public.conversations c
      WHERE c.id = conversation_id
        AND (c.user1_id = auth.uid() OR c.user2_id = auth.uid())
    )
  );

DROP POLICY IF EXISTS users_insert_message_deletes ON public.message_deletes;
CREATE POLICY users_insert_message_deletes ON public.message_deletes
  FOR INSERT TO authenticated
  WITH CHECK (
    user_id = auth.uid()
    AND EXISTS (
      SELECT 1 FROM public.messages m
      JOIN public.conversations c ON c.id = m.conversation_id
      WHERE m.id = message_id
        AND (c.user1_id = auth.uid() OR c.user2_id = auth.uid())
    )
  );
