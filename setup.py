import os
from glob import glob

from setuptools import find_packages, setup

package_name = 'menara'


def data_files():
    files = [
        ('share/ament_index/resource_index/packages',
         ['resource/' + package_name]),
        ('share/' + package_name, ['package.xml', 'PLAN.md']),
        (os.path.join('share', package_name, 'launch'), glob('launch/*.py')),
        (os.path.join('share', package_name, 'config'), glob('config/*.yaml')),
        (os.path.join('share', package_name, 'config', 'zenoh'),
         glob('config/zenoh/*.json5')),
        (os.path.join('share', package_name, 'config', 'cyclonedds'),
         glob('config/cyclonedds/*.xml')),
        (os.path.join('share', package_name, 'config', 'params'),
         glob('config/params/*')),
        (os.path.join('share', package_name, 'tools'),
         glob('tools/*.sh') + glob('tools/*.py')),
    ]
    # Install the built frontend (web/dist) if it exists, preserving tree.
    dist_root = os.path.join('web', 'dist')
    for dirpath, _dirnames, filenames in os.walk(dist_root):
        if not filenames:
            continue
        rel = os.path.relpath(dirpath, dist_root)
        target = os.path.join('share', package_name, 'web')
        if rel != '.':
            target = os.path.join(target, rel)
        files.append((target, [os.path.join(dirpath, f) for f in filenames]))
    return files


setup(
    name=package_name,
    version='0.0.0',
    packages=find_packages(exclude=['test']),
    data_files=data_files(),
    install_requires=['setuptools'],
    zip_safe=True,
    maintainer='mouis',
    maintainer_email='uwaisachmad05@gmail.com',
    description='Web-based Ground Control Station for the ws_miraksa fighter UAV.',
    license='Apache-2.0',
    tests_require=['pytest'],
    entry_points={
        'console_scripts': [
            'menara = menara.main:main',
            'menara_prefetch = menara.tiles:prefetch_main',
            'ros_cam_to_rtsp = menara.ros_cam_to_rtsp:main',
        ],
    },
)
