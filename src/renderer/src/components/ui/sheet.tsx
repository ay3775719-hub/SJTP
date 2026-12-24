import { DialogContent, type DialogContentProps } from './dialog'
export {
  Dialog as Sheet,
  DialogTitle as SheetTitle,
  DialogDescription as SheetDescription,
  DialogClose as SheetClose,
  DialogTrigger as SheetTrigger
} from './dialog'
export function SheetContent(props: Omit<DialogContentProps, 'side'>) {
  return <DialogContent {...props} side="right" />
}
