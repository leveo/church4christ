// Native form navigation has no reliable failure event. Limit the busy state
// to a short interval so an interrupted request never strands the tablet.
export function guardKioskSubmit(form: EventTarget, button: { disabled: boolean }, page: EventTarget) {
  let timer: ReturnType<typeof setTimeout>;
  const restore = () => {
    clearTimeout(timer);
    button.disabled = false;
  };
  form.addEventListener('submit', event => {
    if (button.disabled) {
      event.preventDefault();
      return;
    }
    button.disabled = true;
    timer = setTimeout(restore, 8000);
    queueMicrotask(() => { if (event.defaultPrevented) restore(); });
  });
  page.addEventListener('pageshow', restore);
  page.addEventListener('online', restore);
}
