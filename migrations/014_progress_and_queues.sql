CREATE TABLE lesson_video_progress (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  lesson_id uuid NOT NULL REFERENCES content(id) ON DELETE CASCADE,
  media_id uuid NOT NULL REFERENCES media(id) ON DELETE CASCADE,
  position_seconds integer NOT NULL CHECK (position_seconds BETWEEN 0 AND 86400),
  PRIMARY KEY (user_id,lesson_id,media_id)
);

ALTER TABLE event_registrations ADD COLUMN queued_at timestamptz NOT NULL DEFAULT now();
UPDATE event_registrations SET queued_at=created_at;
CREATE INDEX event_registration_queue ON event_registrations(event_id,status,queued_at,user_id);
ALTER TABLE city_interests ADD COLUMN handled_at timestamptz;

CREATE INDEX support_thread_page ON support_threads(updated_at DESC,id DESC);
CREATE INDEX support_message_page ON support_messages(thread_id,created_at DESC,id DESC);

ALTER TABLE notification_outbox ADD COLUMN optional boolean NOT NULL DEFAULT false;
UPDATE notification_outbox SET optional=true
WHERE split_part(body,chr(10),1) IN ('Новое в JUICY','Обновление в JUICY')
  OR body LIKE 'JUICY: уведомления включены.%' OR body LIKE 'Ответ сотрудника JUICY:%';
