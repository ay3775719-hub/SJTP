import type { ComponentProps } from 'react'
import * as Primitive from '@radix-ui/react-tabs'
export const Tabs = Primitive.Root
export const TabsContent = Primitive.Content
export function TabsList({ className = '', ...props }: ComponentProps<typeof Primitive.List>) {
  return <Primitive.List className={'hunt-tabs ' + className} {...props} />
}
export function TabsTrigger({ className = '', ...props }: ComponentProps<typeof Primitive.Trigger>) {
  return <Primitive.Trigger className={'hunt-tab ' + className} {...props} />
}
