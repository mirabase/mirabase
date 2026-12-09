export const maintainers = ['wanikua'] as const;
export const cc = `cc ${maintainers.map((login) => `@${login}`).join(' ')}`;
