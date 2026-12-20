export function getTranslationDisplayStatus(routing, translation, translationError) {
  if (routing?.status === 'pending' || routing?.translationRequired == null) {
    return {
      label: 'Language identification pending',
      detail: 'The original transcript is available while language detection continues.'
    }
  }
  if (routing.translationRequired === false) {
    return {
      label: 'Translation unnecessary',
      detail: 'The original language is supported; the original transcript is retained.'
    }
  }
  if (translation?.translatedText) {
    return {
      label: 'Translation available',
      detail: `Target language: ${translation.targetLanguage || 'available'}`
    }
  }
  if (translationError) {
    return {
      label: 'Translation unavailable',
      detail: 'The original transcript is preserved.'
    }
  }
  return {
    label: 'Translation pending',
    detail: 'The original transcript is preserved while translation is in progress.'
  }
}
