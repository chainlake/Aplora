import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import type { AuthUserProfile } from '@/lib/auth/use-auth-user';

interface UserAvatarProfileProps {
  className?: string;
  showInfo?: boolean;
  user: AuthUserProfile | null;
}

export function UserAvatarProfile({ className, showInfo = false, user }: UserAvatarProfileProps) {
  return (
    <div className='flex items-center gap-2'>
      <Avatar className={className}>
        <AvatarImage
          className='object-cover'
          src={user?.imageUrl || ''}
          alt={user?.fullName || ''}
        />
        {/* Single initial at text-xs (12px ≈ 40% of the 28px header /
            32px sidebar circle, Gmail/Linear convention): two letters at
            inherited 16px overflowed the 28px header avatar. font-medium
            compensates the small size (craft floor); bg-muted stays
            neutral -- hue belongs to org-avatar, the header stays
            monochrome (Operate: restrained). */}
        <AvatarFallback className='rounded-full text-xs font-medium'>
          {user?.fullName?.trim()?.slice(0, 1)?.toUpperCase() || 'U'}
        </AvatarFallback>
      </Avatar>

      {showInfo && (
        <div className='grid flex-1 text-left text-sm leading-tight'>
          <span className='truncate font-semibold'>{user?.fullName || ''}</span>
          <span className='truncate text-xs'>Free plan</span>
        </div>
      )}
    </div>
  );
}
