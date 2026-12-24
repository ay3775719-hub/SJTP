import type { ComponentProps } from 'react'
import * as Primitive from '@radix-ui/react-scroll-area'
export function ScrollArea({ children, className = '', ...props }: ComponentProps<typeof Primitive.Root>) {
  return (
    <Primitive.Root className={'hunt-scroll ' + className} {...props}>
      <Primitive.Viewport className="hunt-viewport">{children}</Primitive.Viewport>
      <Primitive.Scrollbar className="hunt-scrollbar" orientation="vertical">
        <Primitive.Thumb />
      </Primitive.Scrollbar>
    </Primitive.Root>
  )
}
