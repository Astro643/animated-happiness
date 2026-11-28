import { clientEntry, on } from "remix/component"
import type { Handle } from "remix/component"

// A type alias, not an interface: client entry props must be plain serializable objects.
type SubmitButtonProps = {
  label: string
  pendingLabel: string
  buttonClass: string
}

/**
 * Submit button with pending UI. Remix 3.3's `rmx:navigation` event fires on the submitting button once the
 * form submission is accepted, and its `finished` promise settles after the response has rendered (through
 * redirects), was replaced or cancelled, or failed. Before the script hydrates, or with scripts off, this is
 * an ordinary submit button and the form posts normally.
 */
export const SubmitButton = clientEntry(import.meta.url, function SubmitButton(handle: Handle<SubmitButtonProps>) {
  let pending = false

  return () => {
    const { label, pendingLabel, buttonClass } = handle.props
    return (
      <button
        class={buttonClass}
        type="submit"
        disabled={pending}
        aria-busy={pending ? "true" : undefined}
        mix={on("rmx:navigation", async (event) => {
          pending = true
          handle.update()
          try {
            await event.finished
          } catch (error) {
            console.error("[navigation] form submission failed:", error)
          } finally {
            pending = false
            if (!handle.signal.aborted) handle.update()
          }
        })}
      >
        {pending ? pendingLabel : label}
      </button>
    )
  }
})
