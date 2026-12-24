import type { ComponentProps } from 'react'
import * as Primitive from '@radix-ui/react-progress'
export function Progress({ value = 0, max = 100, className = '', ...props }: ComponentProps<typeof Primitive.Root>) {
  const total = Math.max(1, max)
  const done = Math.min(total, Math.max(0, value ?? 0))
  return (
    <Primitive.Root {...props} className={'hunt-progress ' + className} value={done} max={total}>
      <Primitive.Indicator style={{ transform: 'translateX(' + (done / total - 1) * 100 + '%)' }} />
    </Primitive.Root>
  )
}
