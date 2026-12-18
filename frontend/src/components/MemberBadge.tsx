import { getMemberProfile, isWorkBuddyMember } from '../constants/members';
import type { MemberId } from '../types/hub';

interface MemberBadgeProps {
  memberId: MemberId;
  showEngine?: boolean;
  size?: 'sm' | 'md';
}

export function MemberEmblem({ memberId }: { memberId: MemberId }) {
  if (memberId === 'gemini') return <b aria-hidden="true">云</b>;
  if (isWorkBuddyMember(memberId)) return <b aria-hidden="true">W</b>;
  if (memberId === 'codex') {
    // Codex · 棱镜星芒印
    return (
      <svg
        viewBox="0 0 20 20"
        width="13"
        height="13"
        fill="none"
        aria-hidden="true"
      >
        <path
          d="M10 1.8L12.7 7.3L18.2 10L12.7 12.7L10 18.2L7.3 12.7L1.8 10L7.3 7.3L10 1.8Z"
          fill="currentColor"
        />
      </svg>
    );
  }
  if (memberId === 'antigravity') {
    // Antigravity · 猫耳星标印
    return (
      <svg
        viewBox="0 0 20 20"
        width="13"
        height="13"
        fill="none"
        aria-hidden="true"
      >
        <path
          d="M4.2 5.2L7.6 7.4C8.4 7.1 9.2 7 10 7C10.8 7 11.6 7.1 12.4 7.4L15.8 5.2L15.2 10.6C15.5 13.7 13.3 16.4 10 16.4C6.7 16.4 4.5 13.7 4.8 10.6L4.2 5.2Z"
          fill="currentColor"
        />
      </svg>
    );
  }
  if (memberId === 'deepseek') {
    // DeepSeek · 游鳞波印
    return (
      <svg
        viewBox="0 0 20 20"
        width="13"
        height="13"
        fill="none"
        aria-hidden="true"
      >
        <path
          d="M15.8 10C13.6 6.7 9.9 5.8 6.8 7.5L3.6 5.6L4.7 10L3.6 14.4L6.8 12.5C9.9 14.2 13.6 13.3 15.8 10Z"
          fill="currentColor"
        />
      </svg>
    );
  }
  // 你 · 墨点印
  return (
    <svg
      viewBox="0 0 20 20"
      width="12"
      height="12"
      fill="none"
      aria-hidden="true"
    >
      <circle cx="10" cy="10" r="5.5" fill="currentColor" />
    </svg>
  );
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
      {showEngine && (
        <span className="member-engine">{profile.engineLabel}</span>
      )}
    </span>
  );
}
