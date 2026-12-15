"""Interface commune des connecteurs domotiques.

Un connecteur sait :
  - discover() : lister les périphériques disponibles côté contrôleur
  - poll()     : retourner la valeur courante des périphériques surveillés
  - set_value(): piloter un actionneur (si autorisé côté DomoPi)
"""
from __future__ import annotations

# Abonnés aux changements d'état poussés par un contrôleur (message MQTT
# reçu) : le moteur de scénarios s'y inscrit pour réagir sans attendre son
# tour suivant. Appelés depuis le thread du client MQTT : ils doivent être
# instantanés (le moteur se contente de lever un threading.Event).
_change_hooks: list = []


def on_change(fn):
    if fn not in _change_hooks:
        _change_hooks.append(fn)


def notify_change():
    for fn in _change_hooks:
        try:
            fn()
        except Exception:
            pass


class Connector:
    type_name = "base"
    # True si poll() ne fait que lire un cache local alimenté en continu
    # (MQTT) : le moteur de scénarios le lit alors à chaque seconde via peek().
    # False (HTTP : eedomus, Yamaha) : lu au plus toutes les scenario_poll_s.
    live = False

    def __init__(self, connector_id: int, name: str, config: dict):
        self.id = connector_id
        self.name = name
        self.config = config
        self.last_error = ""   # détail du dernier échec de set_value (pour l'API)

    def start(self):
        """Démarrage (connexion MQTT, etc.). Optionnel."""

    def stop(self):
        """Arrêt propre. Optionnel."""

    def discover(self) -> list[dict]:
        """Liste de dicts : external_id, name, kind, unit, room, meta.

        Clés optionnelles : dimmable (bool — échelle 0-100 % par défaut
        affectée à l'import) ; scale (dict {name, vmin, vmax, step,
        hide_slider, toggle_click, stops...} — échelle dédiée, créée par
        l'import si aucune échelle de ce nom n'existe, puis affectée aux
        nouveaux périphériques ; les énumérations Yamaha s'en servent).
        """
        raise NotImplementedError

    def poll(self, devices: list[dict]) -> dict[str, float | str]:
        """{external_id: valeur} pour les périphériques demandés."""
        raise NotImplementedError

    def set_value(self, device: dict, value: str) -> bool:
        raise NotImplementedError

    def peek(self, devices: list[dict]) -> dict[str, float | str]:
        """Comme poll(), sans journaliser — appelé chaque seconde par le moteur
        de scénarios pour les connecteurs `live`."""
        return self.poll(devices)

    def event_seq(self, device: dict) -> int | None:
        """Numéro du dernier message reçu pour ce périphérique (None si le
        connecteur n'en tient pas) : distingue deux appuis identiques d'une
        télécommande, que la seule valeur ne sépare pas."""
        return None

    def diagnose(self, device: dict) -> dict | None:
        """Éléments de diagnostic d'un périphérique, pour l'admin (facultatif).

        Renvoie `None` si le connecteur n'a rien de particulier à exposer, ou
        un dict `{"title": str, "rows": [(libellé, valeur), ...],
        "notes": [str, ...]}` affiché tel quel dans la fenêtre « Tester et
        exporter ». Ne jamais y mettre d'identifiant : ce contenu part au
        navigateur (mots de passe du contrôleur exclus).
        """
        return None
