import type { ComponentProps } from 'react'
import * as Primitive from '@radix-ui/react-popover'

export const Popover = Primitive.Root
export const PopoverTrigger = Primitive.Trigger
export function PopoverContent({
  container,
  ...props
}: ComponentProps<typeof Primitive.Content> & { container?: HTMLElement | null }) {
  return (
    <Primitive.Portal container={container}>
      <Primitive.Content data-hunt-root="" sideOffset={8} collisionPadding={12} {...props} />
    </Primitive.Portal>
  )
}
