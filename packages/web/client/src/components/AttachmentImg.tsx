import { useAttachmentSrc } from '../useAttachmentSrc.js';

export function AttachmentImg({ id, alt }: { id: number; alt: string }) {
  const src = useAttachmentSrc(id);
  return <img src={src} alt={alt} />;
}

export function AttachmentLink({ id, filename, className }: { id: number; filename: string; className?: string }) {
  const src = useAttachmentSrc(id);
  return (
    <a className={className} href={src} target="_blank" rel="noreferrer" title={filename}>
      <img src={src} alt={filename} />
    </a>
  );
}
