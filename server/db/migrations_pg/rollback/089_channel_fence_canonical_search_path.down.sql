-- Refuse to remove lookup hardening around retained protected content.
-- Empty-instance downgrade only; never delete data to make it possible.
LOCK TABLE public.channels, public.messages, public.threads, public.thread_messages,
  public.channel_expiry_tombstones IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.messages)
     OR EXISTS (SELECT 1 FROM public.threads)
     OR EXISTS (SELECT 1 FROM public.thread_messages)
     OR EXISTS (SELECT 1 FROM public.channel_expiry_tombstones) THEN
    RAISE EXCEPTION '089: refusing canonical fence lookup downgrade while protected content exists';
  END IF;
END $$;
ALTER FUNCTION public.messages_channel_write_fence() RESET search_path;
ALTER FUNCTION public.channel_tombstone_write_interlock() RESET search_path;
ALTER FUNCTION public.thread_channel_write_fence() RESET search_path;
