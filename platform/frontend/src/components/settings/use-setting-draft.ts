import { useEffect, useRef, useState } from "react";

/**
 * One setting while a person edits it on a settings page.
 *
 * The draft starts at the value the server holds and follows that value when
 * it changes: the organization arriving, a save, another admin's change read
 * when the page opens. It follows per setting, so a change to one setting on
 * the server never drops an edit to another.
 *
 * `changed` is what a Save has to send. Build the request from the settings
 * that changed and leave the rest out: a value the person did not touch is
 * the server's to keep.
 */
export function useSettingDraft<T>(saved: T) {
  const [value, setValue] = useState(saved);
  const lastSaved = useRef(saved);
  useEffect(() => {
    if (Object.is(lastSaved.current, saved)) return;
    lastSaved.current = saved;
    setValue(saved);
  }, [saved]);

  return {
    value,
    set: setValue,
    changed: !Object.is(value, saved),
    reset: () => setValue(saved),
  };
}
