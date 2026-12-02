export interface MappedAuthError {
  code: string;
  message: string;
  suggestSignIn?: boolean;
  suggestProviderNote?: boolean;
}

export function mapFirebaseAuthError(error: unknown): MappedAuthError {
  const code =
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : 'auth/unknown';

  switch (code) {
    case 'auth/email-already-in-use':
      return {
        code,
        message:
          'An account with this email already exists. Sign in instead or reset your password.',
        suggestSignIn: true,
      };
    case 'auth/account-exists-with-different-credential':
      return {
        code,
        message:
          'An account already exists with this email using a different sign-in method. Sign in with your original method to link accounts.',
        suggestSignIn: true,
      };
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
      return {
        code,
        message: 'Invalid email or password. Please check your credentials and try again.',
      };
    case 'auth/invalid-email':
      return {
        code,
        message: 'Please enter a valid email address.',
      };
    case 'auth/weak-password':
      return {
        code,
        message: 'Choose a stronger password with at least 8 characters.',
      };
    case 'auth/too-many-requests':
      return {
        code,
        message:
          'Too many consecutive attempts. Please wait a few minutes before trying again.',
      };
    case 'auth/user-disabled':
      return {
        code,
        message: 'This account has been disabled. Contact support for assistance.',
      };
    case 'auth/popup-closed-by-user':
    case 'auth/cancelled-popup-request':
      return {
        code,
        message: 'Google sign-in was cancelled before completion.',
      };
    case 'auth/popup-blocked':
      return {
        code,
        message:
          'Sign-in popup was blocked by your browser. Allow popups for this site and try again.',
      };
    case 'auth/unauthorized-domain':
      return {
        code,
        message:
          'This domain is not yet authorized in Firebase Authentication settings for flowpilot-7f0de.',
        suggestProviderNote: true,
      };
    case 'auth/operation-not-allowed':
      return {
        code,
        message:
          'This sign-in method is not enabled yet in Firebase Authentication for project flowpilot-7f0de.',
        suggestProviderNote: true,
      };
    case 'auth/expired-action-code':
      return {
        code,
        message: 'This verification or reset link has expired. Request a new one below.',
      };
    case 'auth/invalid-action-code':
      return {
        code,
        message: 'This link is invalid or has already been used.',
      };
    case 'auth/requires-recent-login':
      return {
        code,
        message: 'Please sign in again before updating your password.',
      };
    case 'auth/network-request-failed':
      return {
        code,
        message: 'Network error while contacting authentication services. Check your connection.',
      };
    default:
      return {
        code,
        message:
          error instanceof Error && error.message
            ? error.message
            : 'Authentication could not be completed. Please try again.',
      };
  }
}
