import AssetPictures from './AssetPictures'
import type { LibraryLook } from '../assetTypes'
import type { LookImageAction } from './TaskPanel'
export { PictureHistory } from './AssetPictures'

export default function LookPictures(props: {
  look: LibraryLook; person: string; linkedNovel?: boolean; canEdit: boolean; canEditNow: () => boolean;
  action?: LookImageAction; onChange: () => void
}) {
  return <AssetPictures ownerType="look" asset={props.look} label={props.person + ' · ' + props.look.name}
    linkedNovel={props.linkedNovel} canEdit={props.canEdit} canEditNow={props.canEditNow} action={props.action} onChange={props.onChange} />
}
