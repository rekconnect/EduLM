/**
 * Key of the "Classe" field of the student fiche's Scolarité section. It used
 * to be a free-text answer (customAnswers.classe, an import snapshot that also
 * went stale); it is now a picker over the classes of the active school year,
 * backed by the real class placement (Enrollment), so the pupil shows up in the
 * Élèves list and in the class itself.
 */
export const CLASS_FIELD_KEY = "classe";
