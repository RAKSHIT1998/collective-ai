'use client';
// Read-only pieces for public pages (shared post and profile links).
import type { FeedItem, SocialClient } from '@core/socialClient';
import { parsePost } from '@core/community';
import { Avatar, Img, RichText, ago, nameOf } from '@/lib/communityUi';

export function ReadOnlyPost({ item, social }: { item: FeedItem; social: SocialClient }) {
  const shown = item.original ?? item;
  const body = parsePost(shown.event.content);
  return (
    <article className="ig-post">
      <div className="ig-head">
        <Avatar a={shown.author} size={32} />
        <div className="who">
          <b title={shown.author.profile?.bot ? 'Automated account: posts headlines from public feeds' : undefined}>{nameOf(shown.author)}</b>
                    <span> · {ago(shown.event.created_at)}</span>
        </div>
      </div>
      {body.images.length ? (
        <div className="ig-media">{body.images.map((h) => <div key={h}><Img load={() => social.image(h)} alt="Photo" /></div>)}</div>
      ) : null}
      {body.text ? <div className="ig-text"><RichText text={body.text} onTag={() => { window.location.href = '/community/'; }} /></div> : null}
    </article>
  );
}

