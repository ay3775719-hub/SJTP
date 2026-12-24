import { useRef, type ComponentProps } from 'react'
import * as Primitive from '@radix-ui/react-dialog'
import { X } from '@phosphor-icons/react'
import './ui.css'

export const Dialog = Primitive.Root
export const DialogTrigger = Primitive.Trigger
export const DialogClose = Primitive.Close
export const DialogTitle = Primitive.Title
export const DialogDescription = Primitive.Description
export type DialogContentProps = ComponentProps<typeof Primitive.Content> & {
  container?: HTMLElement | null
  side?: 'center' | 'right'
}
export function DialogContent({
  container,
  side = 'center',
  className = '',
  children,
  onCloseAutoFocus,
  onOpenAutoFocus,
  ...props
}: DialogContentProps) {
  const trigger = useRef<HTMLElement | null>(null)
  return (
    <Primitive.Portal container={container ?? undefined}>
      <Primitive.Overlay data-hunt-root="" className="hunt-overlay" />
      <Primitive.Content
        {...props}
        data-hunt-root=""
        data-side={side}
        className={'hunt-dialog ' + className}
        onOpenAutoFocus={(event) => {
          trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
          onOpenAutoFocus?.(event)
        }}
        onCloseAutoFocus={(event) => {
          onCloseAutoFocus?.(event)
          if (!event.defaultPrevented && trigger.current?.isConnected) {
            event.preventDefault()
            trigger.current.focus({ preventScroll: true })
          }
        }}
      >
        {children}
        <Primitive.Close className="hunt-close" aria-label="关闭">
          <X size={17} />
        </Primitive.Close>
      </Primitive.Content>
    </Primitive.Portal>
  )
}
