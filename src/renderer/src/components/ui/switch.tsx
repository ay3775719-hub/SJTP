import type { ComponentProps } from 'react'
import * as Primitive from '@radix-ui/react-switch'
export function Switch({ className = '', ...props }: ComponentProps<typeof Primitive.Root>) {
  return (
    <Primitive.Root {...props} className={'hunt-switch ' + className}>
      <Primitive.Thumb />
    </Primitive.Root>
  )
}
