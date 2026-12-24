import type { ComponentProps } from 'react'
type Variant = 'default' | 'secondary' | 'success' | 'warning' | 'destructive' | 'video' | 'outline'
export function Badge({ variant = 'default', className = '', ...props }: ComponentProps<'span'> & { variant?: Variant }) {
  return <span className={'hunt-badge ' + className} data-variant={variant} {...props} />
}
