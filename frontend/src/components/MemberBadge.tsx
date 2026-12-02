import { getMemberProfile } from '../constants/members';
import type { MemberId } from '../types/hub';

interface MemberBadgeProps {
  memberId: MemberId;
  showEngine?: boolean;
  size?: 'sm' | 'md';
}

export function MemberEmblem({ memberId }: { memberId: MemberId }) {
  return <span aria-hidden="true">{getMemberProfile(memberId).shortTag}</span>;
}

export function MemberBadge({
  memberId,
  showEngine = false,
  size = 'md',
}: MemberBadgeProps) {
  const profile = getMemberProfile(memberId);
  return (
    <span
      className={`member-badge ${profile.accentClass} member-badge-${size}`}
      data-member-id={memberId}
    >
      <span className="member-avatar" aria-hidden="true">
        <MemberEmblem memberId={memberId} />
      </span>
      <span className="member-name">{profile.name}</span>
      {showEngine && profile.name !== profile.engineLabel && (
        <span className="member-engine">{profile.engineLabel}</span>
      )}
    </span>
  );
}
